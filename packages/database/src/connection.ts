// One client connection speaking the Realtime Database wire protocol (version 5), the protocol of the official
// firebase/database and firebase-admin SDKs.
//
// Envelope: {t:"c", d:{t, d}} control messages and {t:"d", d} data messages. On open the server sends the handshake
// {t:"c", d:{t:"h", d:{ts, v:"5", h, s}}}. Requests are {r, a, b}; responses {r, b:{s, d}}; pushes {a, b}.
//
//   q   listen    b: {p, q?, t?, h}   initial data first (a "d" push), then {s:"ok", d:{}} (with w:["no_index"] warnings)
//   n   unlisten  b: {p, q?, t?}
//   g   get       b: {p, q?}          {s:"ok", d:value}
//   p   put       b: {p, d, h?}       h: compare-and-set on the node's hash (transactions); "datastale" on mismatch
//   m   merge     b: {p, d}
//   o / om / oc   onDisconnect put / merge / cancel
//   auth / gauth / unauth             credentials (see auth.ts); s: stats; appcheck / unappeck
//
// Pushes: d (set at p, optional tag t), m (merge at p), c (listen revoked: p, q), ac (auth revoked).
// Requests run one at a time, in order (a client's writes must apply in the order it sent them). A write is
// acknowledged only after the change feed has delivered it to this process's listeners, so the writer sees the server
// event before the ack, as the SDK expects (otherwise its view would flicker back to the old server value).

import { randomBytes } from "node:crypto";
import { resolveCredential, type Credential, type CredentialOptions } from "./auth";
import { parseMergeData, parseSetData, type Principal, type RtdbEngine, type WriteOp } from "./engine";
import type { FeedSubscriber } from "./feed";
import { RtdbError, childKeys, childOf, contains, getAt, joinPath, mergeAt, nodesEqual, parsePath, setAt, splitPath, type Value } from "./node";
import { applyQuery, fromWire, indexToString, isDefaultQuery, loadsAllData, queryKey, type QueryParams } from "./query";
import { indexesAt } from "./rules";
import type { LogEntry } from "./storage";
import type { OnDisconnectStore } from "./ondisconnect";

export interface ConnectionOptions extends CredentialOptions {
  engine: RtdbEngine;
  ns: string;
  host: string;
  send: (msg: string) => void;
  close: (code?: number, reason?: string) => void;
  onDisconnect: OnDisconnectStore;
  /** Longest listen a socket may hold (default 10000). */
  maxListens?: number;
}

/** Applies one log entry to the value of the node at `at`. */
export function applyEntry(cur: Value, at: readonly string[], e: LogEntry): Value {
  const w = splitPath(e.path);
  if (e.kind === "s") {
    if (contains(w, at)) return getAt(e.data as Value, at.slice(w.length));
    if (contains(at, w)) return setAt(cur, w.slice(at.length), e.data as Value);
    return cur;
  }
  const data = e.data as Record<string, Value>;
  if (contains(at, w)) return mergeAt(cur, w.slice(at.length), data);
  if (!contains(w, at)) return cur;
  let out = cur;
  for (const [k, v] of Object.entries(data)) {
    const kp = [...w, ...splitPath(k)];
    if (contains(kp, at)) out = getAt(v, at.slice(kp.length));
    else if (contains(at, kp)) out = setAt(out, kp.slice(at.length), v);
  }
  return out;
}

/** The pushes a plain listener at `at` gets for one log entry (only data at or below `at`). */
export function pushesFor(at: readonly string[], e: LogEntry): Array<{ a: "d" | "m"; p: string; d: unknown }> {
  const w = splitPath(e.path);
  if (contains(at, w)) return [{ a: e.kind === "s" ? "d" : "m", p: e.path, d: e.data }];
  if (!contains(w, at)) return [];
  if (e.kind === "s") return [{ a: "d", p: joinPath(at), d: getAt(e.data as Value, at.slice(w.length)) }];
  const merged: Record<string, Value> = {};
  let any = false;
  for (const [k, v] of Object.entries(e.data as Record<string, Value>)) {
    const kp = [...w, ...splitPath(k)];
    if (contains(kp, at)) return [{ a: "d", p: joinPath(at), d: getAt(v, at.slice(kp.length)) }];
    if (contains(at, kp)) {
      merged[joinPath(kp.slice(at.length))] = v;
      any = true;
    }
  }
  return any ? [{ a: "m", p: joinPath(at), d: merged }] : [];
}

interface Listen {
  path: string[];
  key: string;
  query: QueryParams;
  wireQuery: unknown;
  tag: number | null;
  sub: FeedSubscriber | null;
  /** Query listens: the full value at the path, and the last view sent. */
  cache?: Value;
  view?: Value;
  closed: boolean;
}

export class RtdbConnection {
  readonly id = randomBytes(9).toString("base64url");
  private principal: Principal = { admin: false, auth: null };
  private credential: Credential | null = null;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly listens = new Map<string, Listen>();
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private frames: string[] | null = null;
  private framesLeft = 0;
  private readonly unsubRules: () => void;

  constructor(private readonly o: ConnectionOptions) {
    this.sendRaw({ t: "c", d: { t: "h", d: { ts: Date.now(), v: "5", h: o.host, s: this.id } } });
    this.unsubRules = o.engine.onRulesChanged((ns) => {
      if (ns === o.ns) this.enqueue(() => this.recheckListens());
    });
  }

  get ns(): string {
    return this.o.ns;
  }

  private sendRaw(msg: unknown): void {
    if (this.closed) return;
    try {
      this.o.send(JSON.stringify(msg));
    } catch {}
  }

  private push(a: string, b: unknown): void {
    this.sendRaw({ t: "d", d: { a, b } });
  }

  private respond(r: unknown, s: string, d: unknown): void {
    this.sendRaw({ t: "d", d: { r, b: { s, d } } });
  }

  /** One WebSocket text frame from the client. */
  onFrame(text: string): void {
    if (this.closed) return;
    if (this.frames) {
      this.frames.push(text);
      if (--this.framesLeft > 0) return;
      text = this.frames.join("");
      this.frames = null;
    } else if (text.length <= 6 && /^\d+$/.test(text)) {
      // A frame count before a message split into several frames; "0" is the keepalive.
      const n = Number(text);
      if (n > 1) {
        this.frames = [];
        this.framesLeft = n;
      }
      return;
    }
    let msg: any;
    try {
      msg = JSON.parse(text);
    } catch {
      this.sendRaw({ t: "c", d: { t: "e", d: "invalid JSON" } });
      return;
    }
    if (msg?.t === "c") {
      if (msg.d?.t === "p") this.sendRaw({ t: "c", d: { t: "o", d: {} } });
      return;
    }
    if (msg?.t !== "d" || !msg.d || typeof msg.d !== "object") return;
    const { r, a, b } = msg.d;
    this.enqueue(() => this.handle(r, String(a), b ?? {}));
  }

  private enqueue(fn: () => Promise<void>): void {
    this.queue = this.queue.then(fn).catch((e) => this.o.engine.onError(e));
  }

  private async handle(r: unknown, a: string, b: any): Promise<void> {
    if (this.closed) return;
    try {
      switch (a) {
        case "q":
          return await this.listen(r, b);
        case "n":
          return this.unlisten(r, b);
        case "g":
          return await this.get(r, b);
        case "p":
        case "m":
          return await this.put(r, a, b);
        case "o":
        case "om":
        case "oc":
          return await this.onDisconnectOp(r, a, b);
        case "auth":
        case "gauth":
          return await this.auth(r, b);
        case "unauth":
          this.setCredential(null);
          this.respond(r, "ok", null);
          await this.recheckListens();
          return;
        case "s":
        case "appcheck":
        case "unappeck":
          return this.respond(r, "ok", "");
        default:
          return this.respond(r, "invalid_request", `unknown action ${a}`);
      }
    } catch (e) {
      if (e instanceof RtdbError) this.respond(r, e.code, e.message);
      else {
        this.o.engine.onError(e);
        this.respond(r, "internal_error", "internal error");
      }
    }
  }

  // ---------------------------------------------------------------- auth

  private setCredential(c: Credential | null): void {
    this.credential = c;
    this.principal = c ? c.principal : { admin: false, auth: null };
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    if (c?.expiresAt) {
      const ms = Math.max(0, c.expiresAt - Date.now());
      this.expiryTimer = setTimeout(() => {
        this.expiryTimer = null;
        this.enqueue(async () => {
          this.setCredential(null);
          this.push("ac", { s: "expired_token", d: "Auth token is expired." });
          await this.recheckListens();
        });
      }, Math.min(ms, 2 ** 31 - 1));
      this.expiryTimer.unref?.();
    }
  }

  private async auth(r: unknown, b: any): Promise<void> {
    const cred = typeof b.cred === "string" ? b.cred : "";
    const c = cred ? await resolveCredential(this.o, cred, { authvar: b.authvar, noauth: b.noauth === true }) : null;
    if (!c) {
      this.respond(r, "invalid_token", "Could not parse auth token.");
      return;
    }
    this.setCredential(c);
    this.respond(r, "ok", { auth: c.authObject, expires: c.expiresAt ? Math.floor(c.expiresAt / 1000) : null });
    await this.recheckListens();
  }

  // ---------------------------------------------------------------- listens

  private listenKey(path: string[], q: QueryParams): string {
    return joinPath(path) + "|" + queryKey(q);
  }

  private async listen(r: unknown, b: any): Promise<void> {
    const path = parsePath(b.p);
    const query = loadsAllData(fromWire(b.q)) && !b.t ? fromWire(undefined) : fromWire(b.q);
    const tag = typeof b.t === "number" && !isDefaultQuery(query) ? b.t : null;
    const key = this.listenKey(path, query);
    if (!this.listens.has(key) && this.listens.size >= (this.o.maxListens ?? 10_000)) throw new RtdbError("too_many_listens", "too many listens on this connection");
    if (!(await this.o.engine.canRead(this.ns, this.principal, path, isDefaultQuery(query) ? null : query))) {
      this.respond(r, "permission_denied", "Permission denied");
      return;
    }
    this.removeListen(key);
    const l: Listen = { path, key, query, wireQuery: b.q, tag, sub: null, closed: false };
    this.listens.set(key, l);
    const engine = this.o.engine;
    const sub = await engine.feed.attachSnapshot(
      this.ns,
      () => engine.snapshot(this.ns, path),
      (value, base) => {
        if (l.closed || this.closed) return null;
        return this.makeSubscriber(l, value, base);
      }
    );
    l.sub = sub;
    if (!sub) return;
    const warnings: string[] = [];
    if (query.index.kind === "child" || query.index.kind === "value") {
      const idx = indexesAt(await engine.rules(this.ns), path);
      if (!idx.includes(indexToString(query.index))) warnings.push("no_index");
    }
    this.respond(r, "ok", warnings.length ? { w: warnings } : {});
  }

  /** Builds the feed subscriber of a listen and sends its initial data (synchronously, before any later event). */
  private makeSubscriber(l: Listen, value: Value, base: number): FeedSubscriber {
    const tagged = l.tag !== null;
    const p = joinPath(l.path);
    if (tagged) {
      l.cache = value;
      l.view = applyQuery(value, l.query);
      this.push("d", { p, d: l.view, t: l.tag });
    } else this.push("d", { p, d: value });
    const sub: FeedSubscriber = {
      base,
      onEvent: (e) => {
        if (l.closed) return;
        if (!tagged) {
          for (const m of pushesFor(l.path, e)) this.push(m.a, { p: m.p, d: m.d });
          return;
        }
        const next = applyEntry(l.cache ?? null, l.path, e);
        if (next === l.cache) return;
        l.cache = next;
        const view = applyQuery(next, l.query);
        if (nodesEqual(view, l.view ?? null)) {
          l.view = view;
          return;
        }
        if (l.query.limit !== undefined) {
          this.push("d", { p, d: view, t: l.tag });
        } else {
          // A range without a limit: each child is in or out on its own, so a merge of the changed children is exact.
          const changed: Record<string, Value> = {};
          const keys = new Set([...childKeys(l.view ?? null), ...childKeys(view)]);
          for (const k of keys) {
            const a = childOf(l.view ?? null, k);
            const bb = childOf(view, k);
            if (!nodesEqual(a, bb)) changed[k] = bb;
          }
          this.push("m", { p, d: changed, t: l.tag });
        }
        l.view = view;
      },
      onResync: () => {
        if (l.closed) return;
        this.o.engine.feed
          .attachSnapshot(
            this.ns,
            () => this.o.engine.snapshot(this.ns, l.path),
            (v, b) => (l.closed || this.closed ? null : this.makeSubscriber(l, v, b))
          )
          .then((s) => (l.sub = s))
          .catch((err) => this.o.engine.onError(err));
      },
    };
    return sub;
  }

  private removeListen(key: string): void {
    const l = this.listens.get(key);
    if (!l) return;
    l.closed = true;
    this.listens.delete(key);
    if (l.sub) this.o.engine.feed.detach(this.ns, l.sub);
  }

  private unlisten(r: unknown, b: any): void {
    const path = parsePath(b.p);
    const q = fromWire(b.q);
    this.removeListen(this.listenKey(path, loadsAllData(q) && !b.t ? fromWire(undefined) : q));
    if (r !== undefined) this.respond(r, "ok", {});
  }

  /** After a credential or rules change: revoke the listens the rules no longer allow. */
  private async recheckListens(): Promise<void> {
    for (const l of [...this.listens.values()]) {
      if (l.closed) continue;
      let ok = false;
      try {
        ok = await this.o.engine.canRead(this.ns, this.principal, l.path, isDefaultQuery(l.query) ? null : l.query);
      } catch (e) {
        this.o.engine.onError(e);
      }
      if (!ok) {
        this.removeListen(l.key);
        this.push("c", l.tag !== null ? { p: joinPath(l.path), q: [l.wireQuery] } : { p: joinPath(l.path) });
      }
    }
  }

  // ---------------------------------------------------------------- reads and writes

  private async get(r: unknown, b: any): Promise<void> {
    const path = parsePath(b.p);
    const q = fromWire(b.q);
    if (!(await this.o.engine.canRead(this.ns, this.principal, path, isDefaultQuery(q) ? null : q))) {
      this.respond(r, "permission_denied", "Permission denied");
      return;
    }
    const v = await this.o.engine.read(this.ns, path);
    this.respond(r, "ok", applyQuery(v, q));
  }

  private async put(r: unknown, a: string, b: any): Promise<void> {
    const path = parsePath(b.p);
    const op: WriteOp = a === "p" ? { kind: "set", path, data: parseSetData(b.d) } : { kind: "merge", path, data: parseMergeData(b.d) };
    const version = await this.o.engine.write(this.ns, this.principal, op, typeof b.h === "string" ? { hash: b.h } : {});
    // Acknowledge after our listeners got the change (see the header). Later requests need not wait for it.
    if (version) void this.o.engine.feed.waitFor(this.ns, version).then(() => this.respond(r, "ok", ""));
    else this.respond(r, "ok", "");
  }

  private async onDisconnectOp(r: unknown, a: string, b: any): Promise<void> {
    const path = parsePath(b.p);
    if (a === "oc") {
      await this.o.onDisconnect.cancel(this, path);
      this.respond(r, "ok", "");
      return;
    }
    const op: WriteOp = a === "o" ? { kind: "set", path, data: parseSetData(b.d) } : { kind: "merge", path, data: parseMergeData(b.d) };
    await this.o.onDisconnect.add(this, op, this.principal);
    this.respond(r, "ok", "");
  }

  // ---------------------------------------------------------------- lifecycle

  /** The socket closed: drop the listens and run the onDisconnect operations. */
  async closedByPeer(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubRules();
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    for (const key of [...this.listens.keys()]) this.removeListen(key);
    await this.queue.catch(() => {});
    await this.o.onDisconnect.run(this).catch((e) => this.o.engine.onError(e));
  }

  /**
   * Server shutdown: close the transport so the SDK reconnects (to another process). No "s" control message: the
   * SDK takes that as a permanent kill and stops reconnecting.
   */
  shutdown(reason = "server shutting down"): void {
    this.o.close(1001, reason);
  }
}
