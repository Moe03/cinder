// Transports of one protocol session. A session (one RtdbConnection, the `s` of the handshake) runs on a WebSocket,
// or starts on long polling (the browser SDK's fallback, BrowserPollConnection: JSONP script tags in a hidden iframe)
// and upgrades to a WebSocket:
//
//   client                                server
//   GET /.lp?start=t&cb=N             ->  pLPCommandN('start', id, pw); pRTLPCBN(0, [handshake])
//   GET /.lp?id&pw&ser&seg0&ts0&d0    ->  held until there is something to send (then pRTLPCBN(k, [...]))
//   GET /.lp?dframe=t&id&pw               held open; the client removing its iframe (closing) aborts it
//   WS  /.ws?s=<session>              ->  {t:c, d:{t:a}}            "you may switch"
//   ping, ping on the WebSocket       ->  pong, pong
//   {t:c,d:{t:a}} on the WebSocket    ->  {t:c,d:{t:n}} on the poll ("end of transmission"), then the WebSocket only
//   {t:c,d:{t:n}} on the poll             data the client sent on the WebSocket before this is processed after it
//
// Long-poll sessions live in one process: behind a load balancer, route /.lp by the `id` parameter (or sticky
// sessions). An upgrade WebSocket that reaches another process gets a reset and the client stays on long polling.

import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RtdbConnection } from "./connection";

export interface Transport {
  send(msg: string): void;
  /** Stop sending (a poll transport still takes the client's last segments). */
  close(): void;
  /** Gone for good. */
  finish?(): void;
}

const isControl = (text: string, t: string) => text.startsWith('{"t":"c"') && (() => {
  try {
    return JSON.parse(text)?.d?.t === t;
  } catch {
    return false;
  }
})();

export class Session {
  conn!: RtdbConnection;
  secondary: Transport | null = null;
  private switched = false;
  private primaryEnded = false;
  private ended = false;
  private readonly early: string[] = [];

  constructor(
    public primary: Transport,
    private readonly onEnd: (s: Session) => void
  ) {}

  /** Everything the connection sends goes to the current transport. */
  out(msg: string): void {
    (this.switched ? this.secondary! : this.primary).send(msg);
  }

  fromPrimary(text: string): void {
    if (this.switched && isControl(text, "n")) {
      this.endPrimary();
      this.primary.finish?.();
      return;
    }
    this.conn.onFrame(text);
  }

  /** A WebSocket offering itself as the new transport. */
  attachSecondary(t: Transport): void {
    this.secondary?.close();
    this.secondary = t;
    t.send(JSON.stringify({ t: "c", d: { t: "a", d: {} } }));
  }

  fromSecondary(t: Transport, text: string): void {
    if (t !== this.secondary) return;
    if (!this.switched) {
      if (isControl(text, "p")) return t.send(JSON.stringify({ t: "c", d: { t: "o", d: {} } }));
      if (isControl(text, "a")) {
        this.primary.send(JSON.stringify({ t: "c", d: { t: "n", d: {} } }));
        this.switched = true;
        this.primary.close();
        return;
      }
    }
    if (this.switched && !this.primaryEnded) this.early.push(text);
    else this.conn.onFrame(text);
  }

  /** The client's "n" on the old transport (or that transport went away): what it sent on the new one comes next. */
  private endPrimary(): void {
    if (this.primaryEnded) return;
    this.primaryEnded = true;
    for (const t of this.early.splice(0)) this.conn.onFrame(t);
  }

  transportClosed(t: Transport): void {
    if (t === this.secondary) {
      if (this.switched) this.end();
      else this.secondary = null;
    } else if (t === this.primary) {
      if (this.switched) this.endPrimary();
      else this.end();
    }
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.primary.close();
    this.primary.finish?.();
    this.secondary?.close();
    this.onEnd(this);
  }
}

// ---------------------------------------------------------------- long polling

/** The SDK's base64Encode is web safe, with "." for padding. */
function decodeSegment(d: string): string {
  return Buffer.from(d.replace(/-/g, "+").replace(/_/g, "/").replace(/\./g, "="), "base64").toString("utf8");
}

const js = (s: string) => s.replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

/** How long a poll is held before it is answered empty (the SDK opens a fresh one every 25 s). */
const HOLD_MS = 20_000;
/** A poll session with no request for this long is gone. */
const IDLE_MS = 45_000;

export class LongPoll implements Transport {
  readonly id = randomBytes(9).toString("base64url");
  readonly pw = randomBytes(9).toString("base64url");
  session!: Session;
  lastSeen = Date.now();
  private queue: string[] = [];
  private packet = 0;
  private held: { res: ServerResponse; timer: ReturnType<typeof setTimeout> } | null = null;
  private readonly segs = new Map<number, { ts: number; d: string }>();
  private nextSeg = 0;
  private closing = false;
  private closeSent = false;
  private dframe: ServerResponse | null = null;
  ended = false;

  constructor(private readonly cb: string) {}

  send(msg: string): void {
    if (this.closing) return;
    this.queue.push(msg);
    this.schedule();
  }

  close(): void {
    if (this.closing) return;
    this.closing = true;
    this.schedule();
  }

  private scheduled = false;

  /** Answers the held poll once the current turn is done, so messages sent together travel in one response. */
  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (this.held) this.answer(this.release()!);
    });
  }

  private release(): ServerResponse | null {
    if (!this.held) return null;
    clearTimeout(this.held.timer);
    const res = this.held.res;
    this.held = null;
    return res;
  }

  private body(prefix = ""): string {
    let out = prefix;
    if (this.queue.length) out += `w.pRTLPCB${this.cb}(${this.packet++},[${this.queue.splice(0).join(",")}]);`;
    if (this.closing && !this.closeSent) {
      this.closeSent = true;
      out += `w.pLPCommand${this.cb}('close',${Math.max(0, this.packet - 1)});`;
    }
    return out ? js(`(function(w){${out}})(window.parent||window);`) : "";
  }

  private answer(res: ServerResponse, prefix = ""): void {
    if (res.writableEnded) return;
    res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-cache, no-store" }).end(this.body(prefix));
  }

  /** The start request: the session id and password, then the handshake. */
  start(res: ServerResponse): void {
    this.answer(res, `w.pLPCommand${this.cb}('start',${JSON.stringify(this.id)},${JSON.stringify(this.pw)});`);
  }

  poll(req: IncomingMessage, res: ServerResponse, q: URLSearchParams): void {
    this.lastSeen = Date.now();
    for (let i = 0; q.has(`seg${i}`); i++) {
      const seg = Number(q.get(`seg${i}`));
      const ts = Number(q.get(`ts${i}`));
      const d = q.get(`d${i}`) ?? "";
      if (Number.isInteger(seg) && seg >= this.nextSeg && Number.isInteger(ts) && ts > 0 && ts < 100_000) this.segs.set(seg, { ts, d });
    }
    this.drain();
    const old = this.release();
    if (old) this.answer(old);
    if (this.queue.length || this.closing) return this.answer(res);
    const timer = setTimeout(() => {
      if (this.held?.res === res) this.answer(this.release()!);
    }, HOLD_MS);
    timer.unref?.();
    this.held = { res, timer };
    req.on("close", () => {
      if (this.held?.res === res) this.release();
    });
  }

  /** Reassembles whole messages from consecutive segments and hands them to the session in order. */
  private drain(): void {
    for (;;) {
      const first = this.segs.get(this.nextSeg);
      if (!first) return;
      const parts: string[] = [];
      for (let k = 0; k < first.ts; k++) {
        const s = this.segs.get(this.nextSeg + k);
        if (!s) return;
        parts.push(s.d);
      }
      for (let k = 0; k < first.ts; k++) this.segs.delete(this.nextSeg + k);
      this.nextSeg += first.ts;
      this.session.fromPrimary(decodeSegment(parts.join("")));
    }
  }

  /** The disconnect frame: held open; the client closing removes the iframe, which aborts it. */
  disconnectFrame(req: IncomingMessage, res: ServerResponse): void {
    this.lastSeen = Date.now();
    this.dframe?.end();
    this.dframe = res;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache, no-store" });
    res.write("<html><body></body></html>");
    req.on("close", () => {
      if (this.dframe === res) this.finish();
    });
  }

  idle(now: number): boolean {
    return !this.held && now - this.lastSeen > IDLE_MS;
  }

  /** This transport is over (closed, idle, or the client left). */
  finish(): void {
    if (this.ended) return;
    this.ended = true;
    this.closing = true;
    const held = this.release();
    if (held && !held.writableEnded) held.writeHead(200, { "content-type": "application/javascript" }).end("");
    if (this.dframe && !this.dframe.writableEnded) this.dframe.end();
    this.dframe = null;
    this.session?.transportClosed(this);
  }
}
