// Trusted service accounts: Google's server libraries with service account credentials sign their own access token
// (a self-signed JWT) and cinder admits it as a trusted server, with no admin token. The key is generated here for a
// demo- project and never leaves the test. Skips the REST part without Postgres.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { generateKeyPairSync, createSign } from "node:crypto";
import { pgGate } from "@cinderdb/core/testing";
import { ADMIN_TOKEN, startCinder, type Cinder } from "./harness";
import { trustedAccountKeys, verifyServiceAccountToken } from "../service-accounts";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });

const EMAIL = "server@demo-wire.example.test";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const PUBLIC_PEM = publicKey.export({ type: "spki", format: "pem" }).toString();
const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;

function jwt(claims: Record<string, unknown>, key = privateKey, alg = "RS256"): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = `${enc({ alg, typ: "JWT", kid: "k1" })}.${enc(claims)}`;
  const sig = createSign("RSA-SHA256").update(head).sign(key).toString("base64url");
  return `${head}.${sig}`;
}

describe("verifyServiceAccountToken", () => {
  const keys = trustedAccountKeys([{ clientEmail: EMAIL, publicKey: PUBLIC_PEM }]);
  const now = Math.floor(Date.now() / 1000);
  const base = { iss: EMAIL, sub: EMAIL, iat: now, exp: now + 3600 };

  test("accepts a token for this host, Firestore's host, or a Firestore scope", () => {
    expect(verifyServiceAccountToken(jwt({ ...base, aud: "http://127.0.0.1:7102/v1/projects/p/databases/(default)/documents:commit" }), keys, "127.0.0.1:7102")).toBe(EMAIL);
    expect(verifyServiceAccountToken(jwt({ ...base, aud: "https://firestore.googleapis.com/google.firestore.v1.Firestore" }), keys, "db.example.test")).toBe(EMAIL);
    expect(verifyServiceAccountToken(jwt({ ...base, scope: "https://www.googleapis.com/auth/datastore" }), keys, "x")).toBe(EMAIL);
  });

  test("refuses other hosts, scopes, accounts, keys, algorithms and times", () => {
    const v = (t: string, host = "127.0.0.1:7102") => verifyServiceAccountToken(t, keys, host);
    expect(v(jwt({ ...base, aud: "https://storage.googleapis.com/" }))).toBeNull();
    expect(v(jwt({ ...base, aud: "http://127.0.0.1:9999/" }))).toBeNull();
    expect(v(jwt({ ...base, scope: "https://www.googleapis.com/auth/devstorage.read_only" }))).toBeNull();
    expect(v(jwt({ ...base, iss: "else@demo-wire.example.test", sub: "else@demo-wire.example.test", aud: "http://127.0.0.1:7102/" }))).toBeNull();
    expect(v(jwt({ ...base, sub: "someone-else", aud: "http://127.0.0.1:7102/" }))).toBeNull();
    expect(v(jwt({ ...base, aud: "http://127.0.0.1:7102/" }, other))).toBeNull();
    expect(v(jwt({ ...base, aud: "http://127.0.0.1:7102/" }, privateKey, "HS256"))).toBeNull();
    expect(v(jwt({ ...base, iat: now - 7200, exp: now - 3600, aud: "http://127.0.0.1:7102/" }))).toBeNull();
    expect(v(jwt({ ...base, iat: now, exp: now + 86400, aud: "http://127.0.0.1:7102/" }))).toBeNull();
    expect(v("owner")).toBeNull();
    expect(verifyServiceAccountToken(jwt({ ...base, aud: "http://127.0.0.1:7102/" }), new Map(), "127.0.0.1:7102")).toBeNull();
  });
});

// The token @google-cloud/firestore 8 (google-gax 5) sends over REST with service account credentials, also against
// an emulator host: google-auth-library's self-signed JWT, aud = the URL called. (firebase-admin 13 still bundles
// @google-cloud/firestore 7, which sends the emulator's "owner" header instead; the conformance runner covers v8.)
describe("REST with a service account's self-signed token", () => {
  let c: Cinder;
  beforeAll(async () => {
    // Not "owner": only the signed token may let these requests in.
    c = await startCinder({ adminTokens: [ADMIN_TOKEN], trustedServiceAccounts: [{ client_email: EMAIL, private_key: PRIVATE_PEM }] });
  });
  afterAll(async () => {
    await c?.close();
  });

  const DB = "projects/demo-wire/databases/(default)";
  async function call(path: string, body: unknown, key = privateKey) {
    const url = `http://127.0.0.1:${c.port}/v1/${DB}${path}`;
    const now = Math.floor(Date.now() / 1000);
    const token = jwt({ iss: EMAIL, sub: EMAIL, aud: url, iat: now, exp: now + 3600 }, key);
    const r = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, json: (await r.json()) as any };
  }

  test("writes, then lists collections (a trusted-server call) as admin", async () => {
    const w = await call("/documents:commit", { writes: [{ update: { name: `${DB}/documents/sa_rest/one`, fields: { n: { integerValue: "1" } } } }] });
    expect(w.status).toBe(200);
    const l = await call("/documents:listCollectionIds", {});
    expect(l.status).toBe(200);
    expect(l.json.collectionIds).toContain("sa_rest");
  });

  test("a key the server does not trust is unauthenticated", async () => {
    const r = await call("/documents:listCollectionIds", {}, other);
    expect(r.status).toBe(401);
  });
});
