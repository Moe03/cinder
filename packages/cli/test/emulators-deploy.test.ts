// cinder emulators:start and cinder deploy end to end, on a throwaway local Postgres database: the emulator-only
// endpoints test tools use (rules, clear, hub), mock tokens, the auth emulator, and deploying firestore.rules,
// storage.rules and firestore.indexes.json from an unchanged firebase.json.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { deleteApp as deleteAdminApp, initializeApp as initializeAdminApp } from "firebase-admin/app";
import { getAuth as getAdminAuth } from "firebase-admin/auth";
import { deleteApp, initializeApp } from "firebase/app";
import { connectDatabaseEmulator, get, getDatabase, ref, set } from "firebase/database";
import { createDatabaseServer } from "@cinderdb/database";
import { TEST_PG_URL } from "@cinderdb/core/testing";
import { deploy, DeployError } from "../src/deploy";
import { startEmulators, type RunningEmulators } from "../src/emulators";

const PROJECT = "demo-conf5";
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as any).port;
      s.close(() => resolve(p));
    });
  });

const OPEN_RULES = `rules_version = '2';
service cloud.firestore { match /databases/{db}/documents { match /{d=**} { allow read, write: if true; } } }`;
const OWNER_RULES = `rules_version = '2';
service cloud.firestore { match /databases/{db}/documents {
  match /notes/{uid} { allow read, write: if request.auth != null && request.auth.uid == uid; }
} }`;
const STORAGE_RULES = `rules_version = '2';
service firebase.storage { match /b/{bucket}/o { match /public/{f} { allow read: if true; } } }`;

const DATABASE_RULES = `{ // comments are allowed, as in the Firebase CLI
  "rules": { "notes": { "$uid": { ".read": "auth.uid === $uid", ".write": "auth.uid === $uid" } } }
}`;

let dir: string;
let dbName: string;
let dbUrl: string;
let emu: RunningEmulators;
let fsUrl: string;
let stUrl: string;
let authUrl: string;
let hubUrl: string;
let rtdbUrl: string;

const mockToken = (uid: string, claims: Record<string, unknown> = {}) => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none", typ: "JWT" })}.${b64({ iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, iat: 0, exp: 3600, sub: uid, user_id: uid, ...claims })}.`;
};
const docUrl = (path: string) => `${fsUrl}/v1/projects/${PROJECT}/databases/(default)/documents/${path}`;
const writeDoc = (path: string, token: string | null, fields: Record<string, unknown>) =>
  fetch(docUrl(path), {
    method: "PATCH",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ fields }),
  });
const readDoc = (path: string, token: string | null) => fetch(docUrl(path), { headers: token ? { authorization: `Bearer ${token}` } : {} });

beforeAll(async () => {
  dbName = `cinder_conf5_${Math.random().toString(36).slice(2, 10)}`;
  const admin = new pg.Client({ connectionString: TEST_PG_URL });
  await admin.connect();
  await admin.query(`create database ${dbName}`);
  await admin.end();
  const u = new URL(TEST_PG_URL);
  u.pathname = `/${dbName}`;
  dbUrl = u.toString();

  dir = mkdtempSync(join(tmpdir(), "cinder-emu-test-"));
  const [firestore, storage, auth, database, hub] = await Promise.all([freePort(), freePort(), freePort(), freePort(), freePort()]);
  writeFileSync(join(dir, "database.rules.json"), DATABASE_RULES);
  writeFileSync(join(dir, "firestore.rules"), OPEN_RULES);
  writeFileSync(join(dir, "storage.rules"), STORAGE_RULES);
  writeFileSync(
    join(dir, "firestore.indexes.json"),
    JSON.stringify({ indexes: [{ collectionGroup: "notes", queryScope: "COLLECTION", fields: [{ fieldPath: "owner", order: "ASCENDING" }, { fieldPath: "at", order: "DESCENDING" }] }], fieldOverrides: [] })
  );
  writeFileSync(
    join(dir, "firebase.json"),
    JSON.stringify({
      firestore: { rules: "firestore.rules", indexes: "firestore.indexes.json" },
      storage: { rules: "storage.rules" },
      database: { rules: "database.rules.json" },
      emulators: { firestore: { port: firestore }, storage: { port: storage }, auth: { port: auth }, database: { port: database }, hub: { port: hub } },
    })
  );
  emu = await startEmulators({ configFile: join(dir, "firebase.json"), projectId: PROJECT, databaseUrl: dbUrl, log: () => {} });
  fsUrl = `http://127.0.0.1:${firestore}`;
  stUrl = `http://127.0.0.1:${storage}`;
  authUrl = `http://127.0.0.1:${auth}`;
  hubUrl = `http://127.0.0.1:${hub}`;
  rtdbUrl = `http://127.0.0.1:${database}`;
}, 60_000);

afterAll(async () => {
  await emu?.stop();
  rmSync(dir, { recursive: true, force: true });
  if (!/^cinder_conf5_[a-z0-9]+$/.test(dbName)) throw new Error(`refusing to drop ${dbName}`);
  const admin = new pg.Client({ connectionString: TEST_PG_URL });
  await admin.connect();
  await admin.query(`drop database if exists ${dbName} with (force)`);
  await admin.end();
});

describe("cinder emulators:start", () => {
  test("the env and the hub list the running emulators", async () => {
    expect(emu.env.FIRESTORE_EMULATOR_HOST).toBe(fsUrl.slice(7));
    expect(emu.env.FIREBASE_AUTH_EMULATOR_HOST).toBe(authUrl.slice(7));
    const list = await (await fetch(`${hubUrl}/emulators`)).json();
    expect(Object.keys(list).sort()).toEqual(["auth", "database", "firestore", "hub", "storage"]);
    const r = await fetch(`${hubUrl}/functions/disableBackgroundTriggers`, { method: "PUT" });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "The Cloud Functions emulator is not running." });
  });

  test("mock tokens (exp 3600, iat 0) are accepted and the rules from firebase.json apply", async () => {
    expect((await writeDoc("notes/alice", mockToken("alice"), { t: { stringValue: "x" } })).status).toBe(200);
    expect((await readDoc("notes/alice", null)).status).toBe(200);
  });

  test("PUT :securityRules swaps the rules; a compile error is refused and the old rules stay", async () => {
    const bad = await fetch(`${fsUrl}/emulator/v1/projects/${PROJECT}:securityRules`, { method: "PUT", body: JSON.stringify({ rules: { files: [{ content: "service cloud.firestore {" }] } }) });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.status).toBe("INVALID_ARGUMENT");
    expect((await readDoc("notes/alice", null)).status).toBe(200);
    const ok = await fetch(`${fsUrl}/emulator/v1/projects/${PROJECT}:securityRules`, { method: "PUT", body: JSON.stringify({ rules: { files: [{ content: OWNER_RULES }] } }) });
    expect(ok.status).toBe(200);
    expect((await readDoc("notes/alice", null)).status).toBe(403);
    expect((await readDoc("notes/alice", mockToken("bob"))).status).toBe(403);
    expect((await readDoc("notes/alice", mockToken("alice"))).status).toBe(200);
    expect((await readDoc("notes/alice", "owner")).status).toBe(200);
  });

  test("DELETE .../documents clears the data", async () => {
    const r = await fetch(`${fsUrl}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: "DELETE" });
    expect(r.status).toBe(200);
    expect((await readDoc("notes/alice", "owner")).status).toBe(404);
  });

  test("storage setRules answers like the Storage emulator", async () => {
    const put = (body: unknown) => fetch(`${stUrl}/internal/setRules`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const noFiles = await put({ rules: {} });
    expect(noFiles.status).toBe(400);
    expect(await noFiles.text()).toContain("Request body must include 'rules.files' array");
    const ok = await put({ rules: { files: [{ name: "storage.rules", content: STORAGE_RULES }] } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ message: "Rules updated successfully" });
  });

  test("the auth emulator signs a user up and Firestore accepts its ID token", async () => {
    const r = await fetch(`${authUrl}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "carol@example.com", password: "correct-horse-1", returnSecureToken: true }),
    });
    expect(r.status).toBe(200);
    const { idToken, localId } = await r.json();
    expect(typeof idToken).toBe("string");
    expect((await writeDoc(`notes/${localId}`, idToken, { t: { stringValue: "mine" } })).status).toBe(200);
    expect((await readDoc(`notes/${localId}`, mockToken("someone-else"))).status).toBe(403);
  });
});

describe("the Realtime Database in cinder emulators:start", () => {
  test("database.rules.json applies to every namespace, and setRules changes one of them until the next start", async () => {
    expect(emu.env.FIREBASE_DATABASE_EMULATOR_HOST).toBe(rtdbUrl.slice(7));
    const put = (ns: string, token: string | null) =>
      fetch(`${rtdbUrl}/notes/alice.json?ns=${ns}`, { method: "PUT", body: '"hi"', headers: token ? { authorization: `Bearer ${token}` } : {} });
    for (const ns of ["one", "two"]) {
      expect((await put(ns, null)).status).toBe(401);
      expect((await put(ns, mockToken("bob"))).status).toBe(401);
      expect((await put(ns, mockToken("alice"))).status).toBe(200);
      expect((await put(ns, "owner")).status).toBe(200);
    }
    const setRules = (body: string) => fetch(`${rtdbUrl}/.settings/rules.json?ns=one`, { method: "PUT", headers: { authorization: "Bearer owner" }, body });
    expect(await (await setRules("invalid json %{!@[")).text()).toContain("Parse error");
    expect((await setRules('{ "rules": { ".write": true } }')).status).toBe(200);
    expect((await put("one", null)).status).toBe(200);
    expect((await put("two", null)).status).toBe(401);
    // A new run on the same database starts from the rules in firebase.json again; the data stays.
    const pool = new pg.Pool({ connectionString: dbUrl, max: 2 });
    const server = createDatabaseServer({ pool, listenUrl: dbUrl, namespaces: "any", emulatorMode: true, defaultRules: DATABASE_RULES });
    try {
      await server.start();
      await server.engine.resetRules();
      for (let i = 0; i < 50 && (await put("one", null)).status !== 401; i++) await Bun.sleep(20);
      expect((await put("one", null)).status).toBe(401);
      expect(await (await fetch(`${rtdbUrl}/notes/alice.json?ns=one`, { headers: { authorization: "Bearer owner" } })).json()).toBe("hi");
    } finally {
      await server.close();
      await pool.end();
    }
  });

  test("the web SDK connects with a mock user token and the rules see its uid", async () => {
    const app = initializeApp({ projectId: PROJECT, databaseURL: `http://127.0.0.1?ns=web` }, "emu-rtdb");
    const rtdb = getDatabase(app);
    connectDatabaseEmulator(rtdb, "127.0.0.1", Number(new URL(rtdbUrl).port), { mockUserToken: { sub: "alice" } });
    try {
      await set(ref(rtdb, "notes/alice"), { n: 1 });
      expect((await get(ref(rtdb, "notes/alice"))).val()).toEqual({ n: 1 });
      await expect(set(ref(rtdb, "notes/bob"), 1)).rejects.toThrow(/PERMISSION_DENIED/);
    } finally {
      await deleteApp(app);
    }
  });
});

describe("the Auth emulator's own endpoints in cinder emulators:start", () => {
  test("firebase-admin verifies its ID tokens, codes can be read, and accounts cleared", async () => {
    const signUp = await fetch(`${authUrl}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "dave@example.com", password: "correct-horse-1", returnSecureToken: true }),
    });
    const { idToken, localId } = await signUp.json();
    process.env.FIREBASE_AUTH_EMULATOR_HOST = authUrl.slice(7);
    const app = initializeAdminApp({ projectId: PROJECT }, "emu-auth");
    try {
      expect((await getAdminAuth(app).verifyIdToken(idToken, true)).uid).toBe(localId);
    } finally {
      delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
      await deleteAdminApp(app);
    }
    await fetch(`${authUrl}/identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=fake`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestType: "PASSWORD_RESET", email: "dave@example.com" }),
    });
    const { oobCodes } = await (await fetch(`${authUrl}/emulator/v1/projects/${PROJECT}/oobCodes`)).json();
    expect(oobCodes.at(-1)).toMatchObject({ email: "dave@example.com", requestType: "PASSWORD_RESET" });
    expect((await fetch(`${authUrl}/emulator/v1/projects/${PROJECT}/accounts`, { method: "DELETE" })).status).toBe(200);
    const again = await fetch(`${authUrl}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "dave@example.com", password: "correct-horse-1", returnSecureToken: true }),
    });
    expect(again.status).toBe(400);
  });
});

test("POST /internal/reset empties every bucket, as in the Storage emulator", async () => {
  const owner = { authorization: "Bearer owner" };
  const urls = [`${PROJECT}.appspot.com`, "other-bucket"].map((b) => `${stUrl}/v0/b/${b}/o`);
  for (const u of urls) expect((await fetch(`${u}?name=reset.txt`, { method: "POST", headers: { ...owner, "content-type": "text/plain" }, body: "x" })).status).toBe(200);
  expect((await fetch(`${stUrl}/internal/reset`, { method: "POST" })).status).toBe(200);
  for (const u of urls) expect((await fetch(`${u}/reset.txt`, { headers: owner })).status).toBe(404);
});

describe("email links in cinder emulators:start", () => {
  const send = (body: object) =>
    fetch(`${authUrl}/identitytoolkit.googleapis.com/v1/accounts:${"requestType" in body ? "sendOobCode" : "signInWithEmailLink"}?key=fake`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:5173" },
      body: JSON.stringify(body),
    });
  test.each(["http://localhost:5173/done", "http://127.0.0.1:3000/done", "https://staging.example.com/done"])("a sign-in link may continue to %s, as in the Auth emulator", async (continueUrl) => {
    const email = `link-${Math.random().toString(36).slice(2, 10)}@example.com`;
    const sent = await send({ requestType: "EMAIL_SIGNIN", email, continueUrl, canHandleCodeInApp: true });
    expect([sent.status, await sent.text()]).toEqual([200, expect.stringContaining(email)]);
    const { oobCodes } = await (await fetch(`${authUrl}/emulator/v1/projects/${PROJECT}/oobCodes`)).json();
    const code = oobCodes.findLast((c: any) => c.email === email);
    expect(code).toMatchObject({ requestType: "EMAIL_SIGNIN" });
    const r = await send({ email, oobCode: code.oobCode });
    expect([r.status, ((await r.json()) as any).email]).toEqual([200, email]);
  });
});

describe("cinder deploy", () => {
  const cfg = () => join(dir, "firebase.json");
  const quiet = () => {};

  test("--dry-run compiles and plans, and changes nothing", async () => {
    const r = await deploy({ configFile: cfg(), projectId: PROJECT, dryRun: true, out: quiet });
    expect(r.targets.sort()).toEqual(["firestore:indexes", "firestore:rules", "storage"]);
    expect(r.applied).toEqual([]);
  });

  test("a rules file with an error stops the whole deploy before anything is applied", async () => {
    writeFileSync(join(dir, "storage.rules"), "service firebase.storage { match /b/{bucket}/o { allow read: if ; } }");
    try {
      await expect(deploy({ configFile: cfg(), projectId: PROJECT, firestoreHost: fsUrl.slice(7), storageHost: stUrl.slice(7), databaseUrl: dbUrl, out: quiet })).rejects.toThrow(DeployError);
      // firestore.rules (open) was not released: the owner-only rules from the earlier test still apply.
      expect((await readDoc("notes/x", null)).status).toBe(403);
    } finally {
      writeFileSync(join(dir, "storage.rules"), STORAGE_RULES);
    }
  });

  test("unknown targets and missing destinations are refused", async () => {
    await expect(deploy({ configFile: cfg(), projectId: PROJECT, only: ["hosting"], out: quiet })).rejects.toThrow(/unsupported target "hosting"/);
    const saved = process.env.FIRESTORE_EMULATOR_HOST;
    delete process.env.FIRESTORE_EMULATOR_HOST;
    try {
      await expect(deploy({ configFile: cfg(), projectId: PROJECT, only: ["firestore:rules"], out: quiet })).rejects.toThrow(/running Cinder dev stack/);
    } finally {
      if (saved !== undefined) process.env.FIRESTORE_EMULATOR_HOST = saved;
    }
  });

  test("--only firestore:rules,firestore:indexes,storage releases the rules and builds the indexes", async () => {
    const lines: string[] = [];
    const r = await deploy({
      configFile: cfg(),
      projectId: PROJECT,
      only: ["firestore:rules", "firestore:indexes", "storage"],
      firestoreHost: fsUrl.slice(7),
      storageHost: stUrl.slice(7),
      databaseUrl: dbUrl,
      out: (l) => lines.push(l),
    });
    expect(r.applied.sort()).toEqual(["firestore:indexes", "firestore:rules", "storage"]);
    expect(lines.at(-1)).toBe("+  Deploy complete!");
    // The open rules are live again.
    expect((await readDoc("notes/x", null)).status).toBe(404);
    const got = await (await fetch(`${fsUrl}/emulator/v1/projects/${PROJECT}:securityRules`)).json();
    expect(got.rulesSource.files[0].content).toBe(OPEN_RULES);
    const pool = new pg.Pool({ connectionString: dbUrl, max: 1 });
    try {
      const ix = await pool.query(`select count(*)::int as n from pg_indexes where tablename = 'docstore_docs' and indexname like 'docstore_ix_%'`);
      expect(ix.rows[0].n).toBeGreaterThan(0);
    } finally {
      await pool.end();
    }
    // Idempotent.
    const again = await deploy({ configFile: cfg(), projectId: PROJECT, only: ["firestore:indexes"], databaseUrl: dbUrl, out: (l) => lines.push(l) });
    expect(again.applied).toEqual(["firestore:indexes"]);
    expect(lines.some((l) => /0 built/.test(l))).toBe(true);
  }, 60_000);
});
