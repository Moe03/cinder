// In-process mock of the docstore WebSocket gateway (docs/PROTOCOL.md wire protocol, including
// workstream C's 2026-12-08 additions: sessions with parked replay, `resumed`, doc-snap
// `doc` field, error `res` for subs, ping/pong, close codes). No network: MockSocket is
// handed to the client as its WebSocket implementation.

import { applyOp, LocalOp } from "../mutation";
import { QuerySpec, QueryState, runQuery, specToState } from "../query";
import {
  DocData,
  Timestamp,
  decodeValue,
  encodeValue,
  parseCanonicalField,
  resolvePending,
} from "../values";

type Json = Record<string, any>;

interface StoredDoc {
  data: Json; // wire encoding
  version: number;
  createTime: Json;
  updateTime: Json;
}

interface Sub {
  id: string;
  kind: "doc" | "query";
  path?: string;
  state?: QueryState;
  lastDoc?: { version: number } | null;
  lastList?: Array<{ path: string; version: number }>;
}

interface Session {
  id: string;
  uid: string;
  subs: Map<string, Sub>;
  conn: MockSocket | null;
  parked: Json[];
}

const pathRef = (p: string) => ({ type: "document" as const, path: p, firestore: null });
const ENC = { fn: "gateway", allowSentinels: false, allowDelete: false, ignoreUndefined: false };

let sessionSeq = 0;

export class MockSocket {
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  session: Session | null = null;
  constructor(readonly gw: MockGateway, readonly url: string) {
    gw.sockets.add(this);
    gw.connectAttempts++;
    gw.later(() => {
      if (this.readyState !== 0) return;
      if (!gw.acceptConnections) {
        this.readyState = 3;
        gw.sockets.delete(this);
        this.onclose?.({ code: 1006 });
        return;
      }
      this.readyState = 1;
      this.onopen?.({});
    });
  }
  send(data: string): void {
    if (this.readyState !== 1) throw new Error("socket not open");
    const msg = JSON.parse(data);
    this.gw.later(() => this.gw.receive(this, msg));
  }
  /** Client-initiated close. */
  close(code = 1000): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.gw.detach(this);
    this.gw.later(() => this.onclose?.({ code }));
  }
  /** Server-initiated close. */
  serverClose(code: number): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.gw.detach(this);
    this.gw.later(() => this.onclose?.({ code }));
  }
  deliver(msg: Json): void {
    if (this.readyState !== 1) return;
    this.gw.sent.push(msg);
    this.gw.later(() => {
      if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(msg) });
    });
  }
}

export class MockGateway {
  readonly docs = new Map<string, StoredDoc>();
  readonly sockets = new Set<MockSocket>();
  readonly sessions = new Map<string, Session>();
  readonly received: Json[] = [];
  readonly sent: Json[] = [];
  version = 0;
  latencyMs = 0;
  acceptConnections = true;
  connectAttempts = 0;
  /** When set, only these tokens authenticate. */
  validTokens: Set<string> | null = null;
  /** Asks every open session's socket for a fresh token ({"t":"reauth"}). */
  askReauth(): void {
    for (const s of this.sessions.values()) if (s.conn && s.conn.readyState === 1) s.conn.deliver({ t: "reauth" });
  }
  /** When true the gateway stops answering pings (simulates a dead link). */
  silent = false;
  /** Max subscriptions per session (resource-exhausted beyond). */
  maxSubs = 500;
  /** Committed write keys per uid (the real gateway/core de-duplicate the same way). */
  readonly writeKeys = new Map<string, { version: number }>();
  /** Number of writes actually applied (duplicates answered from writeKeys do not count). */
  applied = 0;
  /** When set, `ready` carries this uid field (null = anonymous); undefined omits it. */
  readyUid: ((token: string) => string | null) | undefined;
  /** When set, write acks are queued here (the commit and its snapshots go out first); call each to send it. */
  heldAcks: Array<() => void> | null = null;
  denyRead: (path: string) => boolean = () => false;
  denyWrite: (path: string) => boolean = () => false;
  private failQueue: Array<{ code: string; message: string }> = [];
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private closed = false;

  readonly WebSocket: new (url: string) => MockSocket;

  constructor() {
    const gw = this;
    this.WebSocket = class extends MockSocket {
      constructor(url: string) {
        super(gw, url);
      }
    };
  }

  later(fn: () => void): void {
    if (this.closed) return;
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.closed) fn();
    }, this.latencyMs);
    this.timers.add(t);
  }

  close(): void {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const s of this.sockets) s.readyState = 3;
    this.sockets.clear();
  }

  failNextWrite(code: string, message = `mock ${code}`): void {
    this.failQueue.push({ code, message });
  }

  messages(type: string): Json[] {
    return this.received.filter((m) => m.t === type);
  }

  /** Ends matching subscriptions with an error, as when the policy revokes access mid-stream. */
  revoke(match: (sub: { kind: string; path?: string; parent?: string }) => boolean, code = "permission-denied"): number {
    let n = 0;
    for (const s of this.sessions.values()) {
      for (const sub of [...s.subs.values()]) {
        if (!match({ kind: sub.kind, path: sub.path, parent: sub.state?.path })) continue;
        s.subs.delete(sub.id);
        this.send(s, { t: "res", id: sub.id, ok: false, code, message: "Missing or insufficient permissions." });
        n++;
      }
    }
    return n;
  }

  /** Drops every connection (server side). Sessions stay resumable unless forget is true. */
  dropAll(code = 1006, forget = false): void {
    for (const s of [...this.sockets]) s.serverClose(code);
    if (forget) this.sessions.clear();
  }

  // -------------------------------------------------------------------------
  // Server-side helpers for tests (bypass policy, still notify listeners)
  // -------------------------------------------------------------------------

  /** Writes plain local values (Timestamp etc. allowed) as if another client did. */
  serverSet(path: string, data: DocData): number {
    return this.commit([{ op: "set", path, data: encodeValue(data, ENC) }]).version;
  }

  serverDelete(path: string): number {
    return this.commit([{ op: "delete", path }]).version;
  }

  read(path: string): DocData | null {
    const d = this.docs.get(path);
    return d ? (decodeValue(d.data, pathRef) as DocData) : null;
  }

  // -------------------------------------------------------------------------
  // Protocol
  // -------------------------------------------------------------------------

  detach(sock: MockSocket): void {
    this.sockets.delete(sock);
    if (sock.session && sock.session.conn === sock) sock.session.conn = null;
  }

  private send(session: Session, msg: Json): void {
    if (session.conn && session.conn.readyState === 1) session.conn.deliver(msg);
    else session.parked.push(msg);
  }

  receive(sock: MockSocket, msg: Json): void {
    if (sock.readyState !== 1) return;
    this.received.push(msg);
    if (msg.t === "ping") {
      if (!this.silent) sock.deliver({ t: "pong", ts: msg.ts });
      return;
    }
    if (this.silent) return;
    if (msg.t === "hello") return this.onHello(sock, msg);
    const s = sock.session;
    if (!s) return;
    if (msg.t === "auth") {
      const token = typeof msg.token === "string" ? msg.token : "";
      if (this.validTokens && !this.validTokens.has(token)) {
        sock.deliver({ t: "error", code: "unauthenticated" });
        this.later(() => sock.serverClose(4401));
        return;
      }
      if ((token || "anon") !== s.uid) return sock.deliver({ t: "auth", id: msg.id, ok: false, code: "failed-precondition" });
      return sock.deliver({ t: "auth", id: msg.id, ok: true, uid: s.uid });
    }
    const id = String(msg.id);
    const fail = (code: string, message: string) => this.send(s, { t: "res", id, ok: false, code, message });
    switch (msg.t) {
      case "get": {
        if (this.denyRead(msg.path)) return fail("permission-denied", "Missing or insufficient permissions.");
        return this.send(s, { t: "res", id, ok: true, doc: this.wireDoc(msg.path) });
      }
      case "query": {
        const docs = this.runSpec(msg.spec);
        if (docs.some((d) => this.denyRead(d.path))) return fail("permission-denied", "Missing or insufficient permissions.");
        return this.send(s, { t: "res", id, ok: true, docs, version: this.version });
      }
      case "count":
        return this.send(s, { t: "res", id, ok: true, count: this.runSpec(msg.spec).length });
      case "write": {
        const ops = msg.ops as Json[];
        if (!Array.isArray(ops) || ops.length === 0) return fail("invalid-argument", "ops must be a non-empty array");
        for (const op of ops) {
          if (!["set", "update", "delete", "create"].includes(op.op)) return fail("invalid-argument", "invalid write op");
          if (this.denyWrite(op.path)) return fail("permission-denied", "Missing or insufficient permissions.");
        }
        const wkey = typeof msg.key === "string" ? `${s.uid}|${msg.key}` : null;
        const prior = wkey ? this.writeKeys.get(wkey) : undefined;
        if (prior) return this.send(s, { t: "res", id, ok: true, version: prior.version });
        const injected = this.failQueue.shift();
        if (injected) return fail(injected.code, injected.message);
        try {
          const r = this.commit(ops);
          this.applied++;
          if (wkey) this.writeKeys.set(wkey, r);
          if (this.heldAcks) return void this.heldAcks.push(() => this.send(s, { t: "res", id, ok: true, version: r.version }));
          return this.send(s, { t: "res", id, ok: true, version: r.version });
        } catch (e: any) {
          return fail(e.code ?? "internal", e.message);
        }
      }
      case "sub": {
        if (s.subs.size >= this.maxSubs) return fail("resource-exhausted", "too many subscriptions");
        const sub: Sub =
          msg.kind === "doc"
            ? { id, kind: "doc", path: msg.path }
            : { id, kind: "query", state: specToState(msg.spec as QuerySpec, pathRef) };
        if (sub.kind === "doc" && this.denyRead(sub.path!)) return fail("permission-denied", "Missing or insufficient permissions.");
        s.subs.set(id, sub);
        this.emitSub(s, sub, true);
        return;
      }
      case "unsub":
        s.subs.delete(id);
        return;
    }
  }

  private onHello(sock: MockSocket, msg: Json): void {
    const token = typeof msg.token === "string" ? msg.token : "";
    if (this.validTokens && !this.validTokens.has(token)) {
      sock.deliver({ t: "error", code: "unauthenticated" });
      this.later(() => sock.serverClose(4401));
      return;
    }
    const uid = token || "anon";
    const resume = (msg.resume ?? {}) as Record<string, number>;
    const old = typeof msg.sessionId === "string" ? this.sessions.get(msg.sessionId) : undefined;
    if (old && old.uid === uid) {
      if (old.conn && old.conn !== sock) old.conn.serverClose(4409);
      for (const id of [...old.subs.keys()]) if (!(id in resume)) old.subs.delete(id);
      const parked = old.parked;
      old.parked = [];
      old.conn = sock;
      sock.session = old;
      sock.deliver({ t: "ready", sessionId: old.id, resumed: [...old.subs.keys()], ...this.uidField(token) });
      for (const p of parked) {
        if (p.t === "snap") {
          if (!old.subs.has(p.id)) continue;
          if (!p.initial && p.version <= Number(resume[p.id] ?? -1)) continue;
        }
        sock.deliver(p);
      }
      return;
    }
    const s: Session = { id: `sess-${++sessionSeq}`, uid, subs: new Map(), conn: sock, parked: [] };
    this.sessions.set(s.id, s);
    sock.session = s;
    sock.deliver({ t: "ready", sessionId: s.id, resumed: [], ...this.uidField(token) });
  }

  private uidField(token: string): Json {
    return this.readyUid ? { uid: this.readyUid(token) } : {};
  }

  private wireDoc(path: string): Json | null {
    const d = this.docs.get(path);
    if (!d) return null;
    return { path, data: d.data, version: d.version, createTime: d.createTime, updateTime: d.updateTime };
  }

  private runSpec(spec: QuerySpec): Json[] {
    const state = specToState(spec, pathRef);
    const all = [...this.docs.entries()].map(([path, d]) => ({ path, data: decodeValue(d.data, pathRef) as DocData }));
    return runQuery(state, all).map((m) => this.wireDoc(m.path)!);
  }

  private emitSub(s: Session, sub: Sub, initial: boolean): void {
    if (sub.kind === "doc") {
      const cur = this.docs.get(sub.path!);
      const curV = cur ? cur.version : null;
      const lastV = sub.lastDoc ? sub.lastDoc.version : null;
      if (!initial && curV === lastV) return;
      const doc = this.wireDoc(sub.path!);
      const changes: Json[] = [];
      if (initial) {
        if (doc) changes.push({ type: "added", doc, oldIndex: -1, newIndex: 0 });
      } else if (!doc) {
        changes.push({ type: "removed", doc: { path: sub.path, data: {}, version: this.version }, oldIndex: 0, newIndex: -1 });
      } else {
        changes.push({ type: sub.lastDoc ? "modified" : "added", doc, oldIndex: sub.lastDoc ? 0 : -1, newIndex: 0 });
      }
      sub.lastDoc = cur ? { version: cur.version } : null;
      this.send(s, { t: "snap", id: sub.id, version: this.version, initial, doc, changes });
      return;
    }
    const all = [...this.docs.entries()].map(([path, d]) => ({ path, data: decodeValue(d.data, pathRef) as DocData }));
    const list = runQuery(sub.state!, all).map((m) => ({ path: m.path, version: this.docs.get(m.path)!.version }));
    if (initial) {
      sub.lastList = list;
      const changes = list.map((d, i) => ({ type: "added", doc: this.wireDoc(d.path), oldIndex: -1, newIndex: i }));
      this.send(s, { t: "snap", id: sub.id, version: this.version, initial: true, changes });
      return;
    }
    const prev = sub.lastList ?? [];
    const nextIdx = new Map(list.map((d, i) => [d.path, i]));
    const prevMap = new Map(prev.map((d) => [d.path, d]));
    const tracker = prev.map((d) => d.path);
    const changes: Json[] = [];
    for (const d of prev) {
      if (nextIdx.has(d.path)) continue;
      const i = tracker.indexOf(d.path);
      tracker.splice(i, 1);
      const old = this.docs.get(d.path);
      changes.push({ type: "removed", doc: old ? this.wireDoc(d.path) : { path: d.path, data: {}, version: this.version }, oldIndex: i, newIndex: -1 });
    }
    const pos = (i: number) => tracker.filter((p) => (nextIdx.get(p) ?? Infinity) < i).length;
    list.forEach((d, i) => {
      const p = prevMap.get(d.path);
      if (!p) {
        const at = pos(i);
        tracker.splice(at, 0, d.path);
        changes.push({ type: "added", doc: this.wireDoc(d.path), oldIndex: -1, newIndex: at });
      } else if (p.version !== d.version) {
        const oldIndex = tracker.indexOf(d.path);
        tracker.splice(oldIndex, 1);
        const at = pos(i);
        tracker.splice(at, 0, d.path);
        changes.push({ type: "modified", doc: this.wireDoc(d.path), oldIndex, newIndex: at });
      }
    });
    sub.lastList = list;
    if (changes.length) this.send(s, { t: "snap", id: sub.id, version: this.version, initial: false, changes });
  }

  /** Applies wire ops atomically (all or nothing), bumps the version, notifies subs. */
  commit(ops: Json[]): { version: number } {
    const now = Timestamp.now();
    const staged = new Map<string, { exists: boolean; data: DocData | null } | undefined>();
    const current = (path: string) => {
      if (staged.has(path)) return staged.get(path);
      const d = this.docs.get(path);
      return d ? { exists: true, data: decodeValue(d.data, pathRef) as DocData } : { exists: false, data: null };
    };
    for (const op of ops) {
      const cur = current(op.path);
      if (op.op === "update" && !cur?.exists) throw Object.assign(new Error(`No document to update: ${op.path}`), { code: "not-found" });
      if (op.op === "create" && cur?.exists) throw Object.assign(new Error(`Document already exists: ${op.path}`), { code: "already-exists" });
      let local: LocalOp;
      if (op.op === "delete") local = { type: "delete", path: op.path };
      else if (op.op === "update") {
        const data = decodeValue(op.data, pathRef) as DocData;
        local = { type: "update", path: op.path, fields: Object.keys(data).map((k) => [parseCanonicalField(k), data[k]] as [string[], unknown]) };
      } else {
        const data = decodeValue(op.data, pathRef) as DocData;
        const merge = op.merge === true ? true : Array.isArray(op.merge) ? op.merge.map((f: string) => parseCanonicalField(f)) : undefined;
        local = { type: "set", path: op.path, data, merge };
      }
      const next = applyOp(cur, local, now);
      staged.set(op.path, next ? { exists: next.exists, data: next.exists ? (resolvePending(next.data, "estimate") as DocData) : null } : undefined);
    }
    const version = ++this.version;
    const ts = encodeValue(now, ENC);
    for (const [path, d] of staged) {
      if (!d || !d.exists) this.docs.delete(path);
      else {
        const prev = this.docs.get(path);
        this.docs.set(path, { data: encodeValue(d.data, ENC) as Json, version, createTime: (prev?.createTime ?? ts) as Json, updateTime: ts as Json });
      }
    }
    for (const s of this.sessions.values()) for (const sub of s.subs.values()) this.emitSub(s, sub, false);
    return { version };
  }
}
