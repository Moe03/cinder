// The email webhook is signed with its own secret, never carries the admin server key, and only goes to https
// (or localhost). Includes an end-to-end run of `cinder-auth serve` sending a sign-in link.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import {
  assertWebhookUrl,
  createEmailWebhookSender,
  SIGNATURE_HEADER,
  signEmailWebhook,
  TIMESTAMP_HEADER,
  verifyEmailWebhook,
} from "../src/email-webhook";
import { SECRET, startHarness, type Harness } from "./helpers";

const HOOK_SECRET = "hook-secret-" + "Mv4Qx8Lr2Tn6Wb9Kc3Hd7Jf1Gs5Pz0Ya".repeat(2);
const SERVER_KEY = "srv-key-" + "Rk5Wm9Lq2Xt7Vn3Bc8Hd1Jf6Gs4Pz0Ya".repeat(2);

interface Received {
  headers: Headers;
  body: string;
}

function receiver() {
  const got: Received[] = [];
  const srv = Bun.serve({
    // Bound to the loopback address the URL names: a wildcard bind can lose 127.0.0.1:<port> to another process.
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      got.push({ headers: req.headers, body: await req.text() });
      return new Response("ok");
    },
  });
  return { got, url: `http://127.0.0.1:${srv.port}/mail`, stop: () => srv.stop(true) };
}

describe("webhook URL rules", () => {
  test("https anywhere, http only to loopback, no credentials in the URL", () => {
    expect(() => assertWebhookUrl("https://mail.example.com/hook")).not.toThrow();
    for (const ok of ["http://localhost:8025/x", "http://127.0.0.1/x", "http://[::1]:9000/x", "http://mailer.localhost/x"]) {
      expect(() => assertWebhookUrl(ok)).not.toThrow();
    }
    for (const bad of ["http://mail.example.com/hook", "http://10.0.0.5/hook", "ftp://mail.example.com", "not a url", "https://u:p@mail.example.com/"]) {
      expect(() => assertWebhookUrl(bad)).toThrow();
    }
  });

  test("a short secret is refused at setup", () => {
    expect(() => createEmailWebhookSender({ url: "https://mail.example.com/hook", secret: "short" })).toThrow();
  });
});

describe("signed delivery", () => {
  const r = receiver();
  afterAll(() => r.stop());

  test("signature verifies; no authorization header; tampering, wrong secret and old requests fail", async () => {
    const send = createEmailWebhookSender({ url: r.url, secret: HOOK_SECRET });
    await send({ kind: "otp", email: "a@example.test", otp: "123456", type: "sign-in" });
    const { headers, body } = r.got.at(-1)!;
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get(SIGNATURE_HEADER)).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(JSON.parse(body)).toEqual({ kind: "otp", email: "a@example.test", otp: "123456", type: "sign-in" });

    expect(await verifyEmailWebhook({ secret: HOOK_SECRET, body, headers })).toBe(true);
    expect(await verifyEmailWebhook({ secret: HOOK_SECRET, body: body.replace("123456", "654321"), headers })).toBe(false);
    expect(await verifyEmailWebhook({ secret: HOOK_SECRET.replace(/.$/, "x"), body, headers })).toBe(false);
    const later = (Number(headers.get(TIMESTAMP_HEADER)) + 301) * 1000;
    expect(await verifyEmailWebhook({ secret: HOOK_SECRET, body, headers, now: later })).toBe(false);
    // Plain record headers work too.
    const rec = { [SIGNATURE_HEADER]: headers.get(SIGNATURE_HEADER)!, [TIMESTAMP_HEADER]: headers.get(TIMESTAMP_HEADER)! };
    expect(await verifyEmailWebhook({ secret: HOOK_SECRET, body, headers: rec })).toBe(true);
  });

  test("the signature covers the timestamp", async () => {
    const body = '{"kind":"otp"}';
    const sig = await signEmailWebhook(HOOK_SECRET, 1_700_000_000, body);
    const headers = { [SIGNATURE_HEADER]: sig, [TIMESTAMP_HEADER]: "1700000001" };
    expect(await verifyEmailWebhook({ secret: HOOK_SECRET, body, headers, now: 1_700_000_001_000 })).toBe(false);
  });

  test("redirects are not followed", async () => {
    const target = receiver();
    const redirector = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.redirect(target.url, 307) });
    try {
      const send = createEmailWebhookSender({ url: `http://127.0.0.1:${redirector.port}/`, secret: HOOK_SECRET });
      await expect(send({ kind: "otp", email: "a@example.test", otp: "1" })).rejects.toThrow();
      expect(target.got.length).toBe(0);
    } finally {
      redirector.stop(true);
      target.stop();
    }
  });
});

describe("cinder-auth serve: sign-in link through the webhook", () => {
  let h: Harness;
  const r = receiver();
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const baseEnv = () => ({
    ...process.env,
    CINDER_AUTH_DATABASE_URL: (h.pool as any).options.connectionString as string,
    BETTER_AUTH_SECRET: SECRET,
    CINDER_AUTH_SERVER_KEY: SERVER_KEY,
    CINDER_AUTH_EMAIL_WEBHOOK_URL: r.url,
    HOST: "127.0.0.1",
  });
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => {
    r.stop();
    await h?.close();
  });

  test("refuses to start without a webhook secret, with the server key as secret, or with a plain http URL", async () => {
    const run = async (env: Record<string, string | undefined>) => {
      const p = Bun.spawn(["bun", cli, "serve"], { env: { ...baseEnv(), PORT: "0", ...env } as any, stdout: "pipe", stderr: "pipe" });
      const code = await p.exited;
      return { code, err: await new Response(p.stderr).text() };
    };
    const a = await run({ CINDER_AUTH_EMAIL_WEBHOOK_SECRET: undefined });
    expect(a.code).toBe(1);
    expect(a.err).toContain("CINDER_AUTH_EMAIL_WEBHOOK_SECRET");
    expect((await run({ CINDER_AUTH_EMAIL_WEBHOOK_SECRET: SERVER_KEY })).code).toBe(1);
    const c = await run({ CINDER_AUTH_EMAIL_WEBHOOK_SECRET: HOOK_SECRET, CINDER_AUTH_EMAIL_WEBHOOK_URL: "http://mail.example.com/hook" });
    expect(c.code).toBe(1);
    expect(c.err).toContain("https");
  });

  test("the sign-in link arrives signed, and the server key is not in the request", async () => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const base = `http://127.0.0.1:${port}`;
    const p = Bun.spawn(["bun", cli, "serve"], {
      env: { ...baseEnv(), PORT: String(port), BETTER_AUTH_URL: base, CINDER_AUTH_EMAIL_WEBHOOK_SECRET: HOOK_SECRET } as any,
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      await h.admin.createUser({ uid: "hookUser0001", email: "hook@example.test" });
      let up = false;
      for (let i = 0; i < 100 && !up; i++) {
        up = await fetch(`${base}/healthz`).then((x) => x.ok, () => false);
        if (!up) await Bun.sleep(50);
      }
      expect(up).toBe(true);
      const res = await fetch(`${base}/api/auth/sign-in/magic-link`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ email: "hook@example.test", callbackURL: base + "/" }),
      });
      expect(res.status).toBe(200);
      for (let i = 0; i < 100 && !r.got.length; i++) await Bun.sleep(20);
      const msg = r.got.at(-1)!;
      expect(JSON.parse(msg.body).kind).toBe("sign-in-link");
      expect(await verifyEmailWebhook({ secret: HOOK_SECRET, body: msg.body, headers: msg.headers })).toBe(true);
      const raw = [...msg.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n") + "\n" + msg.body;
      expect(raw).not.toContain(SERVER_KEY);
      expect(msg.headers.get("authorization")).toBeNull();
    } finally {
      p.kill();
      await p.exited;
    }
  });
});
