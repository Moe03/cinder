// Minimal Pub/Sub REST client (pull, acknowledge, modifyAckDeadline, publish, admin calls for the emulator).
// No SDK dependency. Auth:
// - PUBSUB_EMULATOR_HOST set: plain http to the emulator, no auth.
// - otherwise a service-account key file (the target's credentials.keyFile, readable only by the service): a signed JWT is exchanged
//   for an access token (scope pubsub + monitoring.read), cached until 5 minutes before expiry.
// The key is read from disk, never logged or printed.

import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

export interface PubsubConfig {
  /** projects/<p>/subscriptions/<s> */
  subscription: string;
  emulatorHost?: string;
  keyFile?: string;
  /** Alternative to keyFile: any access token source. */
  tokenProvider?: () => Promise<string>;
  /** A pull with no messages may hang (the emulator long-polls): give up after this and treat it as empty. */
  pullTimeoutMs?: number;
}

export interface ReceivedMessage {
  ackId: string;
  deliveryAttempt?: number;
  message: { data?: string; attributes?: Record<string, string>; messageId?: string; publishTime?: string };
}

const SCOPES = "https://www.googleapis.com/auth/pubsub https://www.googleapis.com/auth/monitoring.read";

export class GoogleAuth {
  private token = "";
  private exp = 0;
  /** scopes: space-separated OAuth scopes; default pubsub + monitoring.read (the consumer and completeness). */
  constructor(
    private keyFile: string,
    private scopes: string = SCOPES
  ) {}

  async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.exp - 300_000) return this.token;
    const key = JSON.parse(readFileSync(this.keyFile, "utf8"));
    const now = Math.floor(Date.now() / 1000);
    const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const unsigned = `${b64u({ alg: "RS256", typ: "JWT", kid: key.private_key_id })}.${b64u({
      iss: key.client_email,
      scope: this.scopes,
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    })}`;
    const sig = createSign("RSA-SHA256").update(unsigned).sign(key.private_key).toString("base64url");
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }),
    });
    if (!res.ok) throw new Error(`token exchange failed: ${res.status}`);
    const j: any = await res.json();
    this.token = j.access_token;
    this.exp = Date.now() + j.expires_in * 1000;
    return this.token;
  }
}

export class PubsubRest {
  readonly base: string;
  private auth?: { accessToken(): Promise<string> };

  constructor(readonly cfg: PubsubConfig) {
    this.base = cfg.emulatorHost ? `http://${cfg.emulatorHost}/v1/` : "https://pubsub.googleapis.com/v1/";
    if (!cfg.emulatorHost && cfg.tokenProvider) this.auth = { accessToken: cfg.tokenProvider };
    else if (!cfg.emulatorHost) {
      if (!cfg.keyFile) throw new Error("a service account key file (credentials.keyFile) is required outside the Pub/Sub emulator");
      this.auth = new GoogleAuth(cfg.keyFile);
    }
  }

  async call<T = any>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown, timeoutMs = 90_000): Promise<T> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.auth) headers.authorization = `Bearer ${await this.auth.accessToken()}`;
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(this.base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ac.signal });
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`pubsub ${method} ${path.split("/").slice(-1)[0]}: ${res.status} ${text.slice(0, 200)}`) as Error & { status?: number };
        err.status = res.status;
        throw err;
      }
      return (text ? JSON.parse(text) : {}) as T;
    } finally {
      clearTimeout(t);
    }
  }

  async pull(maxMessages: number): Promise<ReceivedMessage[]> {
    try {
      const r = await this.call<{ receivedMessages?: ReceivedMessage[] }>(
        "POST",
        `${this.cfg.subscription}:pull`,
        // The emulator keeps an abandoned long poll alive and hands it messages, so poll it with returnImmediately.
        this.cfg.emulatorHost ? { maxMessages, returnImmediately: true } : { maxMessages },
        this.cfg.pullTimeoutMs ?? 60_000
      );
      return r.receivedMessages ?? [];
    } catch (e) {
      if ((e as Error).name === "AbortError" || /aborted/i.test(String((e as Error).message))) return [];
      throw e;
    }
  }

  async ack(ackIds: string[]): Promise<void> {
    for (let i = 0; i < ackIds.length; i += 1000) {
      await this.call("POST", `${this.cfg.subscription}:acknowledge`, { ackIds: ackIds.slice(i, i + 1000) });
    }
  }

  /** ackDeadlineSeconds 0 = nack (redeliver soon). */
  async modifyAckDeadline(ackIds: string[], ackDeadlineSeconds: number): Promise<void> {
    for (let i = 0; i < ackIds.length; i += 1000) {
      await this.call("POST", `${this.cfg.subscription}:modifyAckDeadline`, { ackIds: ackIds.slice(i, i + 1000), ackDeadlineSeconds });
    }
  }

  async publish(topic: string, messages: { data: string; attributes?: Record<string, string> }[]): Promise<string[]> {
    const r = await this.call<{ messageIds: string[] }>("POST", `${topic}:publish`, { messages });
    return r.messageIds;
  }
}

/** Cloud Monitoring timeSeries.list (completeness and lag checks). */
export async function monitoringQuery(token: string, project: string, params: Record<string, string>): Promise<any> {
  const qs = new URLSearchParams(params);
  const res = await fetch(`https://monitoring.googleapis.com/v3/projects/${project}/timeSeries?${qs}`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`monitoring: ${res.status}`);
  return res.json();
}
