// One WebSocket per database instance: hello/ready handshake, reconnect with exponential
// backoff, auth token refresh. Message routing and queues live in client.ts.

import { getAuthTokenProvider, getConfig, resolveUrl, WebSocketLike } from "./config";

export type ConnState = "offline" | "connecting" | "online" | "closed";

export interface ConnectionHooks {
  appName: string;
  databaseId: string;
  /** Resume map for hello: subId -> last version seen. */
  resume(): Record<string, number>;
  /**
   * `resumed`: subscription ids the server kept from the previous session. `user` is the
   * signed-in identity ("u:<uid>" or "anon") when the server or the token provider told us.
   */
  onReady(sessionId: string, resumed: Set<string>, sessionResumed: boolean, user?: string): void;
  onMessage(msg: Record<string, any>): void;
  onDisconnect(): void;
  /** Handshake rejected (e.g. unauthenticated). */
  onAuthError(code: string, message: string): void;
  /** True when nothing is in flight (no unacknowledged write, no pending read): the socket may close while hidden. */
  canSuspend?(): boolean;
  /**
   * The open socket now carries a refreshed token of the same user ({"t":"auth"} accepted): messages held
   * since the auth change may go out. `user` as in onReady.
   */
  onAuthRefreshed?(user?: string): void;
}

const OPEN = 1;

/** A connection that stayed up this long resets the reconnect backoff; a shorter one keeps growing it. */
export const STABLE_CONNECTION_MS = 10_000;

/**
 * Exponential backoff with +-25% jitter, never above `maxMs` (so a long outage settles at one
 * attempt per `maxMs` at most, and many tabs do not reconnect in lockstep).
 */
export function backoffDelay(attempt: number, initialMs: number, maxMs: number): number {
  const base = Math.min(maxMs, initialMs * Math.pow(2, Math.min(attempt, 30)));
  return Math.max(0, Math.round(Math.min(maxMs, base * (0.75 + Math.random() * 0.5))));
}

export class Connection {
  state: ConnState = "offline";
  everOnline = false;
  /** Session id from the last `ready`, sent in the next `hello` so the server can resume subs. */
  private sessionId: string | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private lastSeen = 0;
  /** When the outstanding app-level ping was sent (0 = none outstanding). */
  private pingAt = 0;
  /** Deadline for the outstanding ping (pingTimeoutMs / wakeProbeTimeoutMs, see probe()). */
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Closed because the page is hidden (hiddenPauseMs); any activity or becoming visible reconnects. */
  private hiddenSuspended = false;
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  private ws: WebSocketLike | null = null;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private forceRefresh = false;
  private generation = 0;
  private wanted = false;
  private paused = false;
  /** When the current socket became ready (0 = not ready). */
  private readyAt = 0;
  /** Consecutive handshakes rejected for auth. */
  private authFailures = 0;
  /**
   * The token was rejected again after a forced refresh: stay offline until the auth state
   * changes (notifyDocstoreAuthChanged -> restart) instead of retrying a token that cannot work.
   */
  private authBlocked = false;
  private removeWindowListeners: (() => void) | null = null;
  /** User of the current session ("u:<uid>", "anon"), from `ready`. */
  private user: string | undefined;
  /** Outstanding {"t":"auth"} refresh (one at a time; a newer one replaces it). */
  private pendingAuth: { id: string; timer: ReturnType<typeof setTimeout> } | null = null;
  private authSeq = 0;
  /**
   * Between an auth change and the moment the socket speaks for the new identity (auth reply, or the next ready),
   * session messages are not sent: the server would judge them as the previous user. Callers see send() fail and
   * send again from onAuthRefreshed / onReady, like after a reconnect.
   */
  private holding = false;

  constructor(private readonly hooks: ConnectionHooks) {}

  /** Starts connecting if not already. Every listen, read and write calls this, so it also ends a hidden pause. */
  ensureStarted(): void {
    if (this.state === "closed" || this.paused) return;
    this.wanted = true;
    this.installWindowListeners();
    if (this.hiddenSuspended) {
      this.hiddenSuspended = false;
      this.attempt = 0;
      this.armHiddenPause();
    }
    if (this.state === "offline" && !this.timer && !this.authBlocked) void this.connect();
  }

  /** True while the socket is closed because the page is hidden (see hiddenPauseMs). */
  get suspended(): boolean {
    return this.hiddenSuspended;
  }

  /** True while waiting for a new token after repeated auth rejections. */
  get waitingForAuth(): boolean {
    return this.authBlocked;
  }

  isOnline(): boolean {
    return this.state === "online";
  }

  send(msg: unknown): boolean {
    if (this.holding) return false;
    return this.sendRaw(msg);
  }

  /** True while session messages wait for the new identity (see `holding`). */
  get authPending(): boolean {
    return this.holding;
  }

  private sendRaw(msg: unknown): boolean {
    if (this.state !== "online" || !this.ws || this.ws.readyState !== OPEN) return false;
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  /** Reconnect attempts since the connection was last stable. */
  get failedAttempts(): number {
    return this.attempt;
  }

  /**
   * The auth state or token changed. Online, the new token is sent on the open socket ({"t":"auth"}), so nothing
   * reconnects; a different user, a sign-out, a refused token or no answer falls back to restart().
   */
  async refreshAuth(forceRefresh = false): Promise<void> {
    if (this.state !== "online" || !this.ws) return this.restart();
    // From now on the socket may speak for someone else: hold session messages until we know.
    // A forced refresh (the server asked for a fresh token) keeps the same user and holds nothing.
    if (!forceRefresh) this.holding = true;
    const gen = this.generation;
    let token: string | null = null;
    let uid: string | null | undefined;
    try {
      const provider = getAuthTokenProvider();
      const r = provider ? await provider({ appName: this.hooks.appName, databaseId: this.hooks.databaseId, forceRefresh }) : null;
      if (r && typeof r === "object") {
        token = r.token ?? null;
        uid = r.uid;
      } else token = r ?? null;
    } catch {
      token = null;
    }
    // A reconnect meanwhile already sent a fresh token in its hello.
    if (gen !== this.generation || this.state !== "online") return;
    const user = typeof uid === "string" && uid ? "u:" + uid : uid === null ? "anon" : undefined;
    if (!token || (user !== undefined && this.user !== undefined && user !== this.user)) return this.restart();
    if (this.pendingAuth) clearTimeout(this.pendingAuth.timer);
    const id = `auth${++this.authSeq}`;
    const timer = setTimeout(() => {
      if (this.pendingAuth?.id === id) {
        this.pendingAuth = null;
        this.restart();
      }
    }, getConfig().connectTimeoutMs);
    (timer as { unref?: () => void }).unref?.();
    this.pendingAuth = { id, timer };
    if (!this.sendRaw({ t: "auth", id, token })) {
      clearTimeout(timer);
      this.pendingAuth = null;
      this.restart();
    }
  }

  private onAuthReply(msg: Record<string, any>): void {
    if (!this.pendingAuth || msg.id !== this.pendingAuth.id) return;
    clearTimeout(this.pendingAuth.timer);
    this.pendingAuth = null;
    // Refused (another user, or the server cannot verify it now): start over with a new session.
    if (msg.ok !== true) return this.restart();
    const user = typeof msg.uid === "string" && msg.uid ? "u:" + msg.uid : msg.uid === null ? "anon" : undefined;
    if (user !== undefined) this.user = user;
    const held = this.holding;
    this.holding = false;
    if (held) this.hooks.onAuthRefreshed?.(user);
  }

  /** Drops the socket and reconnects now (used when the auth token changes). */
  restart(): void {
    if (this.pendingAuth) {
      clearTimeout(this.pendingAuth.timer);
      this.pendingAuth = null;
    }
    this.authBlocked = false;
    this.authFailures = 0;
    if (this.state === "closed" || !this.wanted) return;
    this.attempt = 0;
    this.dropSocket();
    this.clearTimer();
    void this.connect();
  }

  /** Disables the network (disableNetwork) until resume() is called. */
  pause(): void {
    this.paused = true;
    this.wanted = false;
    this.clearTimer();
    this.dropSocket();
  }

  resume(): void {
    this.paused = false;
    this.attempt = 0;
    this.ensureStarted();
  }

  close(): void {
    this.wanted = false;
    this.clearTimer();
    this.clearHiddenTimer();
    this.dropSocket();
    this.state = "closed";
    this.removeWindowListeners?.();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.lastSeen = Date.now();
    const every = getConfig().heartbeatMs;
    if (!every || every <= 0) return;
    this.pingAt = 0;
    this.heartbeat = setInterval(() => {
      if (this.state !== "online") return;
      const now = Date.now();
      // Hidden page: dead = a ping went unanswered for a whole interval. Judged from the ping, not from the time
      // since the last message: background tabs run timers late (Chrome: once a minute after 5 min hidden), and a
      // late tick must not recycle a healthy socket (a reconnect costs a TLS handshake and a resubscribe).
      // Visible page: probe() already judged it after pingTimeoutMs; this is the fallback.
      if (this.pingAt && this.lastSeen < this.pingAt) {
        if (now - this.pingAt >= every) this.recycleDeadLink();
        return;
      }
      this.pingAt = 0;
      // Traffic in the last interval already proves the socket is alive: no ping needed.
      if (now - this.lastSeen < every * 0.9) return;
      if (this.isHidden()) {
        if (this.sendRaw({ t: "ping", ts: now })) this.pingAt = now;
      } else {
        this.probe(getConfig().pingTimeoutMs);
      }
    }, every);
    (this.heartbeat as { unref?: () => void }).unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.pingAt = 0;
    this.clearProbeTimer();
  }

  private clearProbeTimer(): void {
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = null;
  }

  /**
   * Proves the open socket alive: sends a ping (unless one is already out) and recycles the socket when nothing at
   * all arrives within timeoutMs. A half-open link (phone slept, network switched, NAT forgot the connection) looks
   * open and never fires close, so without this a listener misses every update until the heartbeat notices, which
   * took 20 to 60 s: a human agent's reply reached the visitor that late (PK Central, 2026-12-04).
   */
  private probe(timeoutMs: number): void {
    if (this.state !== "online" || !timeoutMs || timeoutMs <= 0) return;
    const now = Date.now();
    if (!this.pingAt || this.lastSeen >= this.pingAt) {
      if (!this.sendRaw({ t: "ping", ts: now })) return;
      this.pingAt = now;
    }
    const sentAt = this.pingAt;
    const gen = this.generation;
    this.clearProbeTimer();
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (gen !== this.generation || this.state !== "online" || this.lastSeen >= sentAt) return;
      // A frozen tab can run this timer before the queued pong: leave a hidden page to the heartbeat rule.
      if (this.isHidden()) return;
      this.recycleDeadLink();
    }, timeoutMs);
    (this.probeTimer as { unref?: () => void }).unref?.();
  }

  /** The link is dead: drop it and reconnect (the server resumes the session and replays what was missed). */
  private recycleDeadLink(): void {
    const stable = this.readyAt > 0 && Date.now() - this.readyAt >= STABLE_CONNECTION_MS;
    this.dropSocket();
    if (stable && this.wanted && !this.authBlocked && !this.hiddenSuspended) {
      // A connection that worked for a while died: reconnect now, not after a backoff step.
      this.readyAt = 0;
      this.attempt = 0;
      this.clearTimer();
      void this.connect();
      return;
    }
    this.scheduleReconnect();
  }

  /** The page came back (visible, online, focus, pageshow): an open socket may have died meanwhile. */
  private onWake(): void {
    if (this.state !== "online") return;
    // One ping per wake at most (probe() does not stack them): cheap enough for focus events too.
    this.probe(getConfig().wakeProbeTimeoutMs);
  }

  private clearHiddenTimer(): void {
    if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
    this.hiddenTimer = null;
  }

  private isHidden(): boolean {
    const d = (globalThis as { document?: { visibilityState?: string } }).document;
    return d?.visibilityState === "hidden";
  }

  /** While hidden, closes the socket after hiddenPauseMs with nothing in flight (re-checked until then). */
  private armHiddenPause(): void {
    this.clearHiddenTimer();
    const ms = getConfig().hiddenPauseMs;
    if (!ms || ms <= 0 || !this.isHidden() || this.state === "closed") return;
    this.hiddenTimer = setTimeout(() => {
      this.hiddenTimer = null;
      if (!this.isHidden() || this.state === "closed" || this.paused || !this.wanted || this.hiddenSuspended) return;
      if (this.hooks.canSuspend && !this.hooks.canSuspend()) return this.armHiddenPause();
      this.hiddenSuspended = true;
      this.clearTimer();
      this.dropSocket();
    }, ms);
    (this.hiddenTimer as { unref?: () => void }).unref?.();
  }

  private dropSocket(): void {
    this.stopHeartbeat();
    const ws = this.ws;
    this.ws = null;
    this.generation++;
    const wasConnected = this.state === "online" || this.state === "connecting";
    if (this.state !== "closed") this.state = "offline";
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    if (wasConnected) this.hooks.onDisconnect();
  }

  private scheduleReconnect(): void {
    if (!this.wanted || this.state === "closed" || this.timer || this.authBlocked || this.hiddenSuspended) return;
    // Backoff grows on every close, including sockets that reached `ready` and then dropped
    // quickly (a server that accepts and closes must not be hammered); only a connection that
    // stayed up resets it.
    if (this.readyAt && Date.now() - this.readyAt >= STABLE_CONNECTION_MS) this.attempt = 0;
    this.readyAt = 0;
    const cfg = getConfig();
    const delay = backoffDelay(this.attempt, cfg.reconnectInitialMs, cfg.reconnectMaxMs);
    this.attempt++;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.connect();
    }, delay);
  }

  private async connect(): Promise<void> {
    if (!this.wanted || this.hiddenSuspended || this.state === "closed" || this.state === "connecting" || this.state === "online") return;
    this.state = "connecting";
    const gen = ++this.generation;
    let hintedUid: string | null | undefined;
    // The token is fetched while the socket connects (TLS + upgrade take a few round trips), and `hello` goes out
    // once both are done. Awaiting the token first put its whole latency in front of the connect.
    const tokenReady: Promise<string | null> = (async () => {
      try {
        const provider = getAuthTokenProvider();
        const r = provider
          ? await provider({ appName: this.hooks.appName, databaseId: this.hooks.databaseId, forceRefresh: this.forceRefresh })
          : null;
        if (r && typeof r === "object") {
          hintedUid = r.uid;
          return r.token ?? null;
        }
        return r ?? null;
      } catch {
        return null;
      }
    })();
    let ws: WebSocketLike;
    try {
      const Ctor = getConfig().WebSocket ?? (globalThis as { WebSocket?: any }).WebSocket;
      if (!Ctor) throw new Error("docstore: no WebSocket implementation available");
      ws = new Ctor(resolveUrl(this.hooks.databaseId, this.hooks.appName));
    } catch {
      this.state = "offline";
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    let ready = false;
    // A socket that opens (or hangs) without completing the handshake is recycled.
    const handshake = setTimeout(() => {
      if (gen !== this.generation || ready) return;
      this.dropSocket();
      this.scheduleReconnect();
    }, getConfig().connectTimeoutMs);
    (handshake as { unref?: () => void }).unref?.();
    ws.onopen = () => {
      if (gen !== this.generation) return;
      void tokenReady.then((token) => {
        if (gen !== this.generation || ws.readyState !== OPEN) return;
        const hello: Record<string, unknown> = { t: "hello", token: token ?? "", db: this.hooks.databaseId, resume: this.hooks.resume(), int64: true };
        if (this.sessionId) hello.sessionId = this.sessionId;
        try {
          ws.send(JSON.stringify(hello));
        } catch {
          // the socket died meanwhile: onclose reconnects
        }
      });
    };
    ws.onmessage = (ev) => {
      if (gen !== this.generation) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      } catch {
        return;
      }
      this.lastSeen = Date.now();
      const msgs = Array.isArray(parsed) ? parsed : [parsed];
      for (const msg of msgs as Record<string, any>[]) {
        if (!msg || typeof msg !== "object") continue;
        if (!ready) {
          if (msg.t === "ready") {
            ready = true;
            clearTimeout(handshake);
            this.state = "online";
            this.holding = false;
            this.everOnline = true;
            this.readyAt = Date.now();
            this.authFailures = 0;
            this.forceRefresh = false;
            const sessionResumed = !!this.sessionId && msg.sessionId === this.sessionId;
            const resumed = new Set<string>(sessionResumed && Array.isArray(msg.resumed) ? msg.resumed.map(String) : []);
            this.sessionId = typeof msg.sessionId === "string" ? msg.sessionId : null;
            this.startHeartbeat();
            const uid = "uid" in msg ? msg.uid : hintedUid;
            const user = typeof uid === "string" && uid ? "u:" + uid : uid === null ? "anon" : undefined;
            this.user = user;
            this.hooks.onReady(this.sessionId ?? "", resumed, sessionResumed, user);
          } else if (msg.t === "error") {
            this.hooks.onAuthError(String(msg.code ?? "unauthenticated"), String(msg.message ?? ""));
            this.authRejected();
            return;
          }
          continue;
        }
        if (msg.t === "pong") continue;
        if (msg.t === "auth") {
          this.onAuthReply(msg);
          continue;
        }
        // The server's token copy is about to expire: send a freshly minted one.
        if (msg.t === "reauth") {
          void this.refreshAuth(true);
          continue;
        }
        this.hooks.onMessage(msg);
      }
    };
    const onGone = (ev?: unknown) => {
      if (gen !== this.generation) return;
      clearTimeout(handshake);
      const code = (ev as { code?: number } | undefined)?.code;
      if (code === 4401) return this.authRejected();
      if (code === 1013 || code === 4409) {
        // Session dropped (slow consumer) or taken over: start a fresh session and back off.
        this.sessionId = null;
        if (code === 1013) this.attempt = Math.max(this.attempt, 3);
      }
      this.dropSocket();
      this.scheduleReconnect();
    };
    ws.onclose = onGone;
    ws.onerror = () => onGone();
  }

  /** Token rejected: retry once with a refreshed token, then wait for the auth state to change. */
  private authRejected(): void {
    this.authFailures++;
    this.forceRefresh = true;
    this.dropSocket();
    if (this.authFailures >= 2) {
      this.authBlocked = true;
      this.clearTimer();
      return;
    }
    this.scheduleReconnect();
  }

  private installWindowListeners(): void {
    if (this.removeWindowListeners) return;
    const w = (globalThis as { window?: any }).window;
    if (!w || typeof w.addEventListener !== "function") {
      this.removeWindowListeners = () => {};
      return;
    }
    const wake = () => {
      if (this.hiddenSuspended) {
        // The network came back while hidden: stay paused until the page is shown or used.
        if (this.isHidden()) return;
        this.hiddenSuspended = false;
        this.attempt = 0;
      }
      if (this.state === "offline" && this.wanted && !this.authBlocked) {
        this.clearTimer();
        this.attempt = 0;
        void this.connect();
        return;
      }
      if (!this.isHidden()) this.onWake();
    };
    const onVisible = () => {
      if (w.document?.visibilityState === "visible") {
        this.clearHiddenTimer();
        wake();
      } else this.armHiddenPause();
    };
    w.addEventListener("online", wake);
    w.addEventListener("focus", wake);
    w.addEventListener("pageshow", wake);
    w.document?.addEventListener?.("visibilitychange", onVisible);
    this.armHiddenPause();
    this.removeWindowListeners = () => {
      w.removeEventListener("online", wake);
      w.removeEventListener("focus", wake);
      w.removeEventListener("pageshow", wake);
      w.document?.removeEventListener?.("visibilitychange", onVisible);
    };
  }
}
