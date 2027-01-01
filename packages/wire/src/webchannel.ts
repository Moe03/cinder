// Firestore's WebChannel transport: what the browser build of `firebase/firestore` uses for its Listen and Write
// streams (the emulator serves the same thing at /google.firestore.v1.Firestore/{Listen,Write}/channel).
//
// WebChannel is the BrowserChannel protocol (version 8) of the Closure library, carrying proto3 JSON messages:
//
//   handshake  POST .../channel?VER=8&RID=n&CVER=22&...   body: headers=<k:v\r\n...>&count=N&ofs=0&req0___data__=<json>
//              -> 200 `<len>\n[[0,["c","<SID>","",8,12,30000]]]`; the N messages are the first requests of the stream.
//   forward    POST .../channel?SID=..&RID=n&AID=a          body: count=N&ofs=k&req0___data__=...
//              -> 200 `<len>\n[1,<last array id>,<bytes not yet acknowledged>]`
//   back       GET  .../channel?SID=..&RID=rpc&AID=a&CI=0|1&TYPE=xmlhttp
//              -> 200, a stream of `<len>\n[[id,[<message>]],...]` chunks. CI=0 streams until the server ends it;
//                 CI=1 (long polling, behind a buffering proxy) ends after each batch.
//   terminate  .../channel?SID=..&RID=n&TYPE=terminate
//
// `<len>` counts UTF-16 code units (the client slices responseText); all output is ASCII (non-ASCII is \u-escaped),
// so the count is also the byte count. Every array carries an id; the client acknowledges with AID, and arrays not yet
// acknowledged are kept (within a bounded window) and sent again on the next back channel, so a dropped connection
// loses nothing. Each session runs the same Listen / Write stream handler the gRPC transport runs, as the caller the
// handshake authenticated (the client sends its Authorization header inside the handshake body, `headers=`), so
// policies, redaction, token expiry and re-authentication apply unchanged.
//
// Stream errors are sent as `{"error":{"code","message","status"}}` messages, which the SDK maps to Firestore error
// codes exactly as it does gRPC statuses (UNAUTHENTICATED makes it refresh its token and reconnect).

import type { IncomingMessage, ServerResponse } from "node:http";
import { WireError, restErrorBody } from "./errors";
import type { FirestoreService, Caller, WireRequestInfo } from "./firestore";
import { listenStream, writeStream } from "./listen";
import { normalise } from "./rest";

export interface WebChannelOptions {
  /** Path prefix in front of /google.firestore.v1.Firestore (default ""). */
  prefix?: string;
  /** Allowed CORS origins (default any; the channel carries bearer tokens, never cookies). */
  allowedOrigins?: string[];
  /** Most open sessions per server (default 10,000); a handshake beyond it is refused with 503. */
  maxSessions?: number;
  /** A session with no back channel and no request for this long is closed (default 60 s). */
  idleMs?: number;
  /** Keep-alive interval on a streaming back channel (default 30 s; the client gives up after 45 s of silence). */
  keepaliveMs?: number;
  /** How long a long-polling back channel is held open without data (default 25 s). */
  longPollMs?: number;
  /** A streaming back channel is ended after this long, and the client opens a new one (default 4 min). */
  maxBackChannelMs?: number;
  /** Bytes of sent but unacknowledged arrays kept for resending (default 8 MiB). Older ones are dropped. */
  retransmitBytes?: number;
  /** Bytes queued while no back channel is open before the session fails with RESOURCE_EXHAUSTED (default 32 MiB). */
  maxQueuedBytes?: number;
  maxBodyBytes?: number;
}

type Method = "Listen" | "Write";

interface OutArray {
  id: number;
  text: string;
  written: boolean;
}

/** Async queue of decoded requests (the stream handler iterates it). */
class Inbox implements AsyncIterable<any> {
  private items: any[] = [];
  private waiters: ((r: IteratorResult<any>) => void)[] = [];
  done = false;
  push(v: any) {
    if (this.done) return;
    const w = this.waiters.shift();
    if (w) w({ value: v, done: false });
    else this.items.push(v);
  }
  end() {
    this.done = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<any> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.done) return Promise.resolve({ value: undefined, done: true });
        return new Promise((r) => this.waiters.push(r));
      },
      return: () => {
        this.end();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

/** JSON with every non-ASCII character escaped, so string length equals byte length. */
const asciiJson = (v: unknown) => JSON.stringify(v).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
const chunk = (text: string) => `${text.length}\n${text}`;

interface BackChannel {
  res: ServerResponse;
  poll: boolean;
  timers: ReturnType<typeof setTimeout>[];
}

class Session {
  readonly inbox = new Inbox();
  readonly ac = new AbortController();
  out: OutArray[] = [];
  nextId = 1;
  acked = 0;
  nextOfs = 0;
  back: BackChannel | null = null;
  lastSeen = Date.now();
  closed = false;
  /** Set once the stream ended: no more requests are accepted. */
  finished = false;
  queuedBytes = 0;
  writtenBytes = 0;

  constructor(
    readonly id: string,
    readonly method: Method,
    private readonly hub: WebChannelHub
  ) {}

  push(payload: unknown[]): void {
    if (this.closed) return;
    const id = this.nextId++;
    const text = asciiJson([id, payload]);
    this.out.push({ id, text, written: false });
    this.queuedBytes += text.length;
    if (!this.back && this.queuedBytes > this.hub.maxQueued) {
      // The client stopped reading: end the session instead of buffering without bound.
      this.out = this.out.filter((a) => a.written);
      this.queuedBytes = 0;
      this.hub.close(this, "the client is not reading the channel");
      return;
    }
    this.flush();
  }

  ack(aid: number): void {
    if (!Number.isFinite(aid) || aid <= this.acked) return;
    this.acked = aid;
    let i = 0;
    while (i < this.out.length && this.out[i].id <= aid) {
      if (this.out[i].written) this.writtenBytes -= this.out[i].text.length;
      else this.queuedBytes -= this.out[i].text.length;
      i++;
    }
    if (i) this.out.splice(0, i);
  }

  /** Writes unwritten arrays to the back channel (one chunk); a long poll ends after it. */
  flush(): void {
    const b = this.back;
    if (!b) return;
    const pending = this.out.filter((a) => !a.written);
    if (!pending.length) return;
    for (const a of pending) {
      a.written = true;
      this.queuedBytes -= a.text.length;
      this.writtenBytes += a.text.length;
    }
    b.res.write(chunk(`[${pending.map((a) => a.text).join(",")}]`));
    // Written arrays stay until acknowledged, within the retransmit window.
    while (this.writtenBytes > this.hub.retransmit && this.out.length && this.out[0].written) {
      this.writtenBytes -= this.out[0].text.length;
      this.acked = Math.max(this.acked, this.out[0].id);
      this.out.shift();
    }
    if (b.poll) this.detach(true);
  }

  attach(res: ServerResponse, poll: boolean, aid: number): void {
    this.detach(true);
    this.lastSeen = Date.now();
    if (Number.isFinite(aid) && aid < this.acked) {
      // Arrays the client never got were dropped from the window: it must start over.
      res.writeHead(200, this.hub.headers(true));
      res.end(chunk(asciiJson([[this.acked + 1, ["stop"]]])));
      this.hub.close(this, null);
      return;
    }
    this.ack(aid);
    // Everything not acknowledged goes out again on the new back channel.
    for (const a of this.out) {
      if (a.written) {
        a.written = false;
        this.writtenBytes -= a.text.length;
        this.queuedBytes += a.text.length;
      }
    }
    res.writeHead(200, this.hub.headers(true));
    const b: BackChannel = { res, poll, timers: [] };
    this.back = b;
    res.on("close", () => {
      if (this.back === b) this.detach(false);
    });
    if (this.out.length) {
      this.flush();
      if (poll) return;
    }
    if (poll) {
      b.timers.push(setTimeout(() => this.back === b && this.push(["noop"]), this.hub.longPollMs));
    } else {
      const ka = setInterval(() => this.back === b && this.push(["noop"]), this.hub.keepaliveMs);
      b.timers.push(ka as any, setTimeout(() => this.back === b && this.detach(true), this.hub.maxBackMs));
    }
    for (const t of b.timers) (t as any).unref?.();
  }

  detach(end: boolean): void {
    const b = this.back;
    if (!b) return;
    this.back = null;
    this.lastSeen = Date.now();
    for (const t of b.timers) clearTimeout(t), clearInterval(t as any);
    if (end) {
      try {
        b.res.end();
      } catch {}
    }
  }
}

export interface WebChannelHub {
  readonly maxQueued: number;
  readonly retransmit: number;
  readonly longPollMs: number;
  readonly keepaliveMs: number;
  readonly maxBackMs: number;
  headers(back: boolean): Record<string, string>;
  close(s: Session, reason: string | null): void;
}

/** Form body fields; repeated keys keep the last value. */
function parseForm(body: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const [k, v] of new URLSearchParams(body)) m.set(k, v);
  return m;
}

/** `Key:Value\r\n` lines (the encoded init headers) as lower-cased header entries. */
function parseHeaderBlock(s: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!s) return out;
  for (const line of s.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return out;
}

async function readBody(req: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const ch of req) {
    n += (ch as Buffer).length;
    if (n > max) throw new WireError("invalid-argument", `Request payload size exceeds the limit: ${max} bytes.`);
    chunks.push(ch as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function randomSid(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString("base64url");
}

export interface WebChannelHandler {
  (req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  /** Open sessions. */
  readonly sessions: number;
  /** Ends every session (server shutdown). */
  close(): void;
}

export function createWebChannelHandler(svc: FirestoreService, opts: WebChannelOptions = {}): WebChannelHandler {
  const prefix = (opts.prefix ?? "").replace(/\/+$/, "");
  const maxSessions = opts.maxSessions ?? 10_000;
  const idleMs = opts.idleMs ?? 60_000;
  const maxBody = opts.maxBodyBytes ?? 32 << 20;
  const sessions = new Map<string, Session>();
  const origins = opts.allowedOrigins;

  const hub: WebChannelHub = {
    maxQueued: opts.maxQueuedBytes ?? 32 << 20,
    retransmit: opts.retransmitBytes ?? 8 << 20,
    longPollMs: opts.longPollMs ?? 25_000,
    keepaliveMs: opts.keepaliveMs ?? 30_000,
    maxBackMs: opts.maxBackChannelMs ?? 240_000,
    headers(back) {
      const h: Record<string, string> = { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" };
      if (back) h["cache-control"] = "private, max-age=0";
      return h;
    },
    close(s, reason) {
      if (s.closed) return;
      if (reason) {
        // Tell the client why, then stop.
        const { body } = restErrorBody(new WireError("resource-exhausted", reason));
        s.out.push({ id: s.nextId++, text: asciiJson([s.nextId - 1, [body]]), written: false });
        s.flush();
      }
      s.closed = true;
      s.finished = true;
      s.inbox.end();
      s.ac.abort(new WireError("cancelled", "channel closed"));
      s.detach(true);
      sessions.delete(s.id);
    },
  };

  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const s of sessions.values()) if (!s.back && now - s.lastSeen > idleMs) hub.close(s, null);
  }, Math.min(idleMs, 15_000));
  (sweeper as any).unref?.();

  function cors(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin;
    if (!origin || (origins && !origins.includes(origin))) return;
    // The SDK sends credentialed requests (withCredentials), which need the origin echoed. Nothing here reads cookies.
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("access-control-allow-credentials", "true");
    res.setHeader("vary", "origin");
    res.setHeader("access-control-expose-headers", "x-client-wire-protocol, x-http-session-id, x-http-initial-response");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    const asked = req.headers["access-control-request-headers"];
    if (asked) res.setHeader("access-control-allow-headers", String(asked));
    res.setHeader("access-control-max-age", "3600");
  }

  /** Decodes `reqN___data__` messages into proto3 JSON requests. */
  function messages(form: Map<string, string>, method: Method): { ofs: number; reqs: any[] } {
    const count = Number(form.get("count") ?? "0");
    const ofs = Number(form.get("ofs") ?? "0");
    if (!Number.isInteger(count) || count < 0 || count > 1000 || !Number.isInteger(ofs) || ofs < 0) throw new WireError("invalid-argument", "bad channel request");
    const reqs: any[] = [];
    for (let i = 0; i < count; i++) {
      const raw = form.get(`req${i}___data__`);
      if (raw === undefined) throw new WireError("invalid-argument", "only raw JSON channel messages are supported");
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        throw new WireError("invalid-argument", "Invalid JSON payload received.");
      }
      reqs.push(normalise(`google.firestore.v1.${method}Request`, json));
    }
    return { ofs, reqs };
  }

  function deliver(s: Session, ofs: number, reqs: any[]): void {
    if (ofs > s.nextOfs) throw new WireError("invalid-argument", "channel messages out of order");
    for (let i = 0; i < reqs.length; i++) {
      if (ofs + i < s.nextOfs) continue; // a retried request: already delivered
      s.nextOfs = ofs + i + 1;
      if (!s.finished) s.inbox.push(reqs[i]);
    }
  }

  function start(s: Session, caller: Caller | null, failure: unknown): void {
    const responseType = `google.firestore.v1.${s.method}Response`;
    const send = (r: any) => s.push([normalise(responseType, r)]);
    const fail = (e: unknown) => {
      if (s.closed) return;
      const { status, body } = restErrorBody(e);
      if (status === 500) svc.onError(e);
      s.finished = true;
      s.inbox.end();
      s.push([body]);
    };
    if (!caller) return fail(failure);
    const run = s.method === "Listen" ? listenStream(svc, caller, s.inbox, send, s.ac.signal) : writeStream(svc, caller, s.inbox, send);
    run.then(
      () => {
        if (s.closed) return;
        s.finished = true;
        s.push(["close"]);
      },
      (e) => {
        if (s.ac.signal.aborted && s.closed) return;
        fail(e);
      }
    );
  }

  const handle = async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://x");
    if (!url.pathname.startsWith(prefix + "/google.firestore.v1.Firestore/")) return false;
    const m = /^\/google\.firestore\.v1\.Firestore\/(Listen|Write)\/channel(\/test)?$/.exec(url.pathname.slice(prefix.length));
    if (!m) return false;
    cors(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return true;
    }
    const method = m[1] as Method;
    const q = url.searchParams;
    const fail = (status: number, text: string) => {
      if (!res.headersSent) res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
      res.end(text);
      return true;
    };
    try {
      if (m[2]) {
        // Buffering proxy test (older clients): answer the two phases the client expects.
        if (q.get("MODE") === "init") {
          res.writeHead(200, hub.headers(false)).end(asciiJson([null, null]));
          return true;
        }
        res.writeHead(200, hub.headers(false)).end("11111");
        return true;
      }
      if (q.get("VER") !== "8") return fail(400, "Unsupported channel version");
      const sid = q.get("SID");
      const type = q.get("TYPE");
      const aid = q.has("AID") ? Number(q.get("AID")) : NaN;

      if (!sid || sid === "null") {
        // Handshake.
        if (req.method !== "POST" && !q.has("$req")) return fail(400, "Bad handshake");
        if (sessions.size >= maxSessions) return fail(503, "Too many channels");
        const body = q.has("$req") ? q.get("$req")! : await readBody(req, maxBody);
        const form = parseForm(body);
        const headers: Record<string, string | string[] | undefined> = { ...(req.headers as any) };
        Object.assign(headers, parseHeaderBlock(q.get("$httpHeaders")), parseHeaderBlock(form.get("headers")));
        const database = q.get("database");
        const { ofs, reqs } = messages(form, method);
        const s = new Session(randomSid(), method, hub);
        sessions.set(s.id, s);
        const info: WireRequestInfo = { headers, remoteAddress: req.socket?.remoteAddress, transport: "webchannel" };
        let caller: Caller | null = null;
        let failure: unknown = null;
        try {
          caller = await svc.caller(info);
        } catch (e) {
          failure = e;
        }
        if (database && reqs.length && !reqs[0].database) reqs[0].database = database;
        deliver(s, ofs, reqs);
        start(s, caller, failure);
        res.writeHead(200, hub.headers(false));
        res.end(chunk(asciiJson([[0, ["c", s.id, "", 8, 12, hub.keepaliveMs]]])));
        return true;
      }

      const s = sessions.get(sid);
      if (!s) return fail(400, "Unknown SID");
      s.lastSeen = Date.now();
      if (type === "terminate") {
        hub.close(s, null);
        res.writeHead(200, hub.headers(false)).end();
        return true;
      }
      if (req.method === "GET" && q.get("RID") === "rpc") {
        s.attach(res, q.get("CI") === "1", aid);
        return true;
      }
      if (req.method !== "POST") return fail(400, "Bad request");
      const form = parseForm(await readBody(req, maxBody));
      s.ack(aid);
      const { ofs, reqs } = messages(form, method);
      if (s.closed) return fail(400, "Unknown SID");
      deliver(s, ofs, reqs);
      const unacked = s.out.reduce((n, a) => n + (a.id > s.acked ? a.text.length : 0), 0);
      res.writeHead(200, hub.headers(false));
      res.end(chunk(asciiJson([s.back ? 1 : 0, s.nextId - 1, unacked])));
      return true;
    } catch (e) {
      const { status, body } = restErrorBody(e);
      if (status === 500) svc.onError(e);
      if (!res.headersSent) res.writeHead(status === 500 ? 500 : 400, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
      return true;
    }
  } as WebChannelHandler;
  Object.defineProperty(handle, "sessions", { get: () => sessions.size });
  (handle as any).close = () => {
    clearInterval(sweeper);
    for (const s of [...sessions.values()]) hub.close(s, null);
  };
  return handle;
}
