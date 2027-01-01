#!/usr/bin/env node
/**
 * cinder-auth: run the auth server from env.
 *
 *   cinder-auth migrate                create or upgrade the tables, then exit
 *   cinder-auth serve                  serve HTTP on PORT (default 7201), HOST (default 127.0.0.1)
 *   cinder-auth import <users.json>    import a `firebase auth:export` file (passwords kept, see MIGRATING.md)
 *
 * Env (see README.md for the full list):
 *   CINDER_AUTH_DATABASE_URL (or DATABASE_URL), BETTER_AUTH_SECRET (32+), BETTER_AUTH_URL (public origin),
 *   CINDER_AUTH_TRUSTED_ORIGINS, CINDER_AUTH_PROJECT_ID, CINDER_AUTH_SERVER_KEY (enables the admin RPC),
 *   CINDER_AUTH_TRUST_PROXY / CINDER_AUTH_TRUSTED_PROXIES, GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET,
 *   FIREBASE_SCRYPT_*, CINDER_AUTH_EMAIL_WEBHOOK_URL + CINDER_AUTH_EMAIL_WEBHOOK_SECRET (POSTs each email,
 *   signed, to your own mailer), CINDER_AUTH_AUDIT=stdout.
 */
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Pool } from "pg";
import { jsonLineAuditLogger, type AuditLogger } from "./audit.ts";
import { isServerCaller } from "./client-ip.ts";
import { createEmailWebhookSender } from "./email-webhook.ts";
import { createAuthHttpHandler, toNodeListener } from "./http.ts";
import { importFirebaseUsers } from "./import-firebase-users.ts";
import { createAuthServer, type EmailSenders } from "./server.ts";

const env = process.env;

function fail(msg: string): never {
  console.error(`cinder-auth: ${msg}`);
  process.exit(1);
}

function pool(): Pool {
  const url = env.CINDER_AUTH_DATABASE_URL ?? env.DATABASE_URL;
  if (!url) fail("set CINDER_AUTH_DATABASE_URL (or DATABASE_URL)");
  return new Pool({ connectionString: url, max: Number(env.CINDER_AUTH_POOL_MAX || 10) });
}

const mask = (e: string) => {
  const [u, d] = e.split("@");
  return `${(u ?? "").slice(0, 2)}***@${d ?? ""}`;
};

/**
 * Email delivery: POST to CINDER_AUTH_EMAIL_WEBHOOK_URL (your own mailer; a JSON body with `kind`, `email` and
 * `url` or `otp`), signed with CINDER_AUTH_EMAIL_WEBHOOK_SECRET (email-webhook.ts; https only, plain http only to
 * localhost). The admin server key is never sent. Without a URL, emails are dropped and a masked line is logged;
 * CINDER_AUTH_DEV_LOG_EMAIL=1 prints links and codes instead (local development only).
 */
function emailSenders(): EmailSenders {
  const hook = env.CINDER_AUTH_EMAIL_WEBHOOK_URL;
  const devLog = env.CINDER_AUTH_DEV_LOG_EMAIL === "1";
  if (devLog && env.NODE_ENV === "production") fail("CINDER_AUTH_DEV_LOG_EMAIL prints sign-in links and codes and is refused with NODE_ENV=production");
  let post: ((payload: Record<string, string>) => Promise<void>) | null = null;
  if (hook) {
    if (!env.CINDER_AUTH_EMAIL_WEBHOOK_SECRET) fail("CINDER_AUTH_EMAIL_WEBHOOK_URL needs CINDER_AUTH_EMAIL_WEBHOOK_SECRET (32+ characters, not the server key)");
    if (env.CINDER_AUTH_SERVER_KEY && env.CINDER_AUTH_EMAIL_WEBHOOK_SECRET === env.CINDER_AUTH_SERVER_KEY) {
      fail("CINDER_AUTH_EMAIL_WEBHOOK_SECRET must not be the server key");
    }
    try {
      post = createEmailWebhookSender({ url: hook, secret: env.CINDER_AUTH_EMAIL_WEBHOOK_SECRET });
    } catch (e) {
      fail((e as Error).message);
    }
  }
  const send = async (body: Record<string, string>) => {
    if (post) return post(body);
    if (devLog) console.log(JSON.stringify({ event: "email.dev", ...body }));
    else console.warn(JSON.stringify({ event: "email.dropped", kind: body.kind, to: mask(body.email) }));
  };
  return {
    sendSignInLink: ({ email, url }) => send({ kind: "sign-in-link", email, url }),
    sendOtp: ({ email, otp, type }) => send({ kind: "otp", email, otp, type }),
    sendResetPassword: ({ email, url }) => send({ kind: "reset-password", email, url }),
    sendVerificationEmail: ({ email, url }) => send({ kind: "verify-email", email, url }),
    sendVerifyAndChangeEmail: ({ email, currentEmail, url }) => send({ kind: "verify-and-change-email", email, url, ...(currentEmail ? { currentEmail } : {}) }),
  };
}

function audit(): AuditLogger | null {
  return env.CINDER_AUTH_AUDIT === "stdout" ? jsonLineAuditLogger() : null;
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === "import") {
    if (!arg) fail("usage: cinder-auth import <firebase-auth-export.json>");
    const p = pool();
    try {
      const data = JSON.parse(await readFile(arg, "utf8"));
      const r = await importFirebaseUsers(p, data);
      console.log(JSON.stringify({ ...r, skipped: r.skipped.slice(0, 50), skippedCount: r.skipped.length }, null, 2));
    } finally {
      await p.end();
    }
    return;
  }
  if (cmd !== "migrate" && cmd !== "serve") fail("usage: cinder-auth <migrate|serve|import <file>>");

  const serverKey = env.CINDER_AUTH_SERVER_KEY || null;
  if (serverKey && serverKey.length < 32) fail("CINDER_AUTH_SERVER_KEY must be at least 32 characters");
  const p = pool();
  const logger = audit();
  const server = createAuthServer({
    pool: p,
    email: emailSenders(),
    audit: logger,
    ...(serverKey ? { rateLimitExempt: (req: Request) => isServerCaller(req, serverKey) } : {}),
  });

  if (cmd === "migrate") {
    await server.migrate();
    console.log("cinder-auth: migrate done");
    await p.end();
    return;
  }

  const handler = createAuthHttpHandler({
    server,
    serverKey,
    audit: logger,
    log: (fields) => console.warn(JSON.stringify(fields)),
  });
  const port = Number(env.PORT || 7201);
  const host = env.HOST || "127.0.0.1";
  const http = createServer(toNodeListener(handler));
  http.listen(port, host, () => {
    console.log(JSON.stringify({ event: "listening", host, port, baseURL: server.baseURL, adminRpc: !!serverKey, rateLimit: server.rateLimitEnabled }));
  });
  const stop = () => {
    http.close(() => void p.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((e) => fail((e as Error)?.stack ?? String(e)));
