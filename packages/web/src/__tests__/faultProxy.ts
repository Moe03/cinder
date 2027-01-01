// Fault-injecting proxy between the browser client and a gateway. It wraps the WebSocket
// implementation handed to configureDocstoreWeb({ WebSocket }), so it sits on the real wire
// (JSON frames) in front of either the in-process gateway (real ws) or the mock gateway.
//
// Faults are the ones a real network produces:
// - refused or hanging connections (no `ready` ever arrives),
// - the link dying, optionally with frames in flight lost (e.g. a write's reply),
// - inbound latency (order preserved per socket, also when the latency changes mid-stream: a frame
//   never overtakes an earlier one, as on a real TCP connection).
// A TCP connection never loses a frame and keeps going, so "drop" always kills the socket too.

type Json = Record<string, any>;

interface SocketLike {
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface FaultRules {
  /** Refuse new connections (closed with 1006 before opening). */
  refuse: boolean;
  /** Open the socket but swallow everything from the server (a hung handshake). */
  blackhole: boolean;
  /** Inbound latency in ms. */
  delayInMs: number;
  /** Lose this inbound frame and kill the link right after (frame in flight when the link died). */
  loseIn: (msg: Json) => boolean;
  /** Lose this outbound frame and kill the link (sent into a dead link). */
  loseOut: (msg: Json) => boolean;
  /** Deliver this inbound frame, then kill the link (e.g. a server that drops right after `ready`). */
  killAfterIn: (msg: Json) => boolean;
}

/** Deterministic PRNG for chaos runs (mulberry32). */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class FaultProxy {
  readonly rules: FaultRules = { refuse: false, blackhole: false, delayInMs: 0, loseIn: () => false, loseOut: () => false, killAfterIn: () => false };
  /** Time of every connection attempt (for backoff checks). */
  readonly attempts: number[] = [];
  readonly live = new Set<ProxySocket>();
  kills = 0;
  lostIn = 0;
  lostOut = 0;
  /** Every frame the client sent through the proxy (parsed), oldest first. */
  readonly sent: Json[] = [];
  readonly WebSocket: new (url: string) => SocketLike;

  constructor(readonly Inner: new (url: string) => SocketLike) {
    const proxy = this;
    this.WebSocket = class extends ProxySocket {
      constructor(url: string) {
        super(proxy, url);
      }
    } as any;
  }

  /** Kills every open link (as a network blip does). */
  killAll(): void {
    for (const s of [...this.live]) s.kill();
  }

  /**
   * Every open link goes half-open, as when a phone sleeps or switches networks, or a NAT forgets the connection:
   * the socket still looks open on both ends, but nothing gets through in either direction and no close event comes.
   * Only the client noticing (heartbeat or wake probe) and reconnecting gets data flowing again.
   */
  stallAll(): void {
    for (const s of [...this.live]) s.stall();
  }
}

export class ProxySocket implements SocketLike {
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  private inner: SocketLike | null = null;
  private state = 0;
  private dead = false;
  /** Half-open (see FaultProxy.stallAll): frames vanish both ways, nobody sees a close. */
  private stalled = false;
  /** Inbound frames waiting for their delivery time, in arrival order. */
  private inbox: Array<{ at: number; deliver: () => void }> = [];
  private inboxTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly proxy: FaultProxy, url: string) {
    proxy.attempts.push(Date.now());
    if (proxy.rules.refuse) {
      setTimeout(() => this.gone(1006), 0);
      return;
    }
    const inner = new proxy.Inner(url);
    this.inner = inner;
    proxy.live.add(this);
    const blackhole = proxy.rules.blackhole;
    inner.onopen = () => {
      if (this.dead) return;
      this.state = 1;
      this.onopen?.({});
    };
    inner.onmessage = (ev) => {
      if (this.dead || blackhole || this.stalled) return;
      let msg: Json;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (proxy.rules.loseIn(msg)) {
        proxy.lostIn++;
        this.kill();
        return;
      }
      const killAfter = proxy.rules.killAfterIn(msg);
      const deliver = () => {
        if (this.dead) return;
        this.onmessage?.({ data: ev.data });
        if (killAfter) this.kill();
      };
      // FIFO: with frames still waiting (sent under a higher latency), this one waits behind them even when the
      // latency is lower now. Delivering it at once used to reorder the stream when a test calmed the network.
      const at = Date.now() + Math.max(0, proxy.rules.delayInMs);
      if (!this.inbox.length && proxy.rules.delayInMs <= 0) deliver();
      else {
        this.inbox.push({ at, deliver });
        this.pumpInbox();
      }
    };
    inner.onclose = (ev: any) => {
      if (!this.stalled) this.gone(ev?.code ?? 1006);
    };
    inner.onerror = () => {
      if (!this.stalled) this.gone(1006);
    };
  }

  private pumpInbox(): void {
    if (this.inboxTimer || !this.inbox.length) return;
    this.inboxTimer = setTimeout(() => {
      this.inboxTimer = null;
      const now = Date.now();
      while (this.inbox.length && this.inbox[0].at <= now && !this.dead) this.inbox.shift()!.deliver();
      if (this.dead) this.dropInbox();
      else this.pumpInbox();
    }, Math.max(0, this.inbox[0].at - Date.now()));
  }

  /** Frames still waiting when the link dies are lost with it. */
  private dropInbox(): void {
    if (this.inboxTimer) clearTimeout(this.inboxTimer);
    this.inboxTimer = null;
    this.inbox = [];
  }

  get readyState(): number {
    return this.state;
  }

  send(data: string): void {
    if (this.state !== 1 || !this.inner) throw new Error("socket not open");
    if (this.stalled) return;
    let msg: Json = {};
    try {
      msg = JSON.parse(data);
    } catch {
      // pass through
    }
    this.proxy.sent.push(msg);
    if (this.proxy.rules.loseOut(msg)) {
      this.proxy.lostOut++;
      this.kill();
      return;
    }
    this.inner.send(data);
  }

  close(code?: number): void {
    if (this.dead) return;
    this.dead = true;
    this.dropInbox();
    this.state = 3;
    this.proxy.live.delete(this);
    try {
      this.inner?.close(code && code >= 3000 ? code : 1000);
    } catch {
      // ignore
    }
    setTimeout(() => this.onclose?.({ code: code ?? 1000 }), 0);
  }

  /** The link goes half-open: the client keeps an OPEN socket that never delivers or receives anything again. */
  stall(): void {
    if (this.dead) return;
    this.stalled = true;
  }

  /** The link dies: both ends see an abnormal close. */
  kill(): void {
    if (this.dead) return;
    this.proxy.kills++;
    try {
      this.inner?.close(4000);
    } catch {
      // ignore
    }
    this.gone(1006);
  }

  private gone(code: number): void {
    if (this.dead) return;
    this.dead = true;
    this.dropInbox();
    this.state = 3;
    this.proxy.live.delete(this);
    const cb = this.onclose;
    setTimeout(() => cb?.({ code }), 0);
  }
}
