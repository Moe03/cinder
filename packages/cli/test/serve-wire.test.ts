// `cinder serve --roles all` with the wire role, end to end: the real binary (src/bin.ts) serves Google's protocols on
// CINDER_WIRE_PORT next to the main port, and the unmodified official SDKs connect to it by endpoint, the way they
// reach the Firebase emulators. firebase-admin writes as a trusted server (admin token); the firebase web SDK signs up
// through the Identity Toolkit, writes and listens under the config's rules, and uploads through Firebase Storage
// REST under storage.authorize. firebase-admin's Auth and Storage clients reach the admin APIs through their emulator
// host variables, admitted by CINDER_WIRE_ADMIN_FROM. Synthetic data only.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import { initializeApp as initializeAdminApp, deleteApp as deleteAdminApp } from "firebase-admin/app";
import { getFirestore as getAdminFirestore } from "firebase-admin/firestore";
import { getAuth as getAdminAuth } from "firebase-admin/auth";
import { getStorage as getAdminStorage } from "firebase-admin/storage";
import { initializeApp, deleteApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from "firebase/auth";
import { connectFirestoreEmulator, doc, getDoc, onSnapshot, setDoc, terminate, getFirestore, type Firestore } from "firebase/firestore";
import { connectStorageEmulator, getBytes, getStorage, ref, uploadString } from "firebase/storage";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const BIN = join(import.meta.dir, "..", "src", "bin.ts");
const APP = join(import.meta.dir, "fixtures", "wire-app");
const ADMIN_TOKEN = "wire-admin-" + "w".repeat(40);
const PROJECT = "demo-wire";

let db: TestDb;
let dir = "";
let base = "";
let wirePort = 0;
let rtdbPort = 0;
let child: ChildProcess | null = null;
let output = "";
let webApp: FirebaseApp | null = null;
let webDb: Firestore | null = null;
const adminApp = initializeAdminApp({ projectId: PROJECT }, "serve-wire-admin");

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s: any = createServer();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as any).port;
      s.close(() => res(port));
    });
  });
}

function envFor(port: number): Record<string, string> {
  const keep = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CINDER_") && !k.startsWith("DOCSTORE_") && !k.startsWith("BETTER_AUTH_") && !k.startsWith("FIRESTORE_"))) as Record<string, string>;
  return {
    ...keep,
    CINDER_DATABASE_URL: db.url,
    CINDER_ROLES: "all",
    CINDER_WIRE_PORT: String(wirePort),
    CINDER_WIRE_ADMIN_TOKEN: ADMIN_TOKEN,
    CINDER_WIRE_ADMIN_FROM: "127.0.0.1",
    CINDER_PROJECT_ID: PROJECT,
    // A normal production server: everything below must work, and no emulator trust may leak in.
    NODE_ENV: "production",
    CINDER_DATABASE_PORT: String(rtdbPort),
    CINDER_DATABASE_NAMESPACES: "demo-rtdb",
    CINDER_CONSOLE_TOKEN: "console-" + "c".repeat(40),
    BETTER_AUTH_SECRET: "auth-secret-" + "a".repeat(40),
    BETTER_AUTH_URL: `http://127.0.0.1:${port}`,
    CINDER_STORAGE_SECRET: "storage-secret-" + "b".repeat(40),
    CINDER_STORAGE_DIR: dir,
    CINDER_STORAGE_PUBLIC_URL: `http://127.0.0.1:${port}`,
    CINDER_STORAGE_BUCKET: "default",
    HOST: "127.0.0.1",
    PORT: String(port),
  };
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 15_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}\n--- cinder output ---\n${output}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function code(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "ok";
  } catch (e: any) {
    return String(e?.code ?? e);
  }
}

beforeAll(async () => {
  db = await createTestDb();
  dir = mkdtempSync(join(tmpdir(), "cinder-serve-wire-"));
  const port = await freePort();
  wirePort = await freePort();
  rtdbPort = await freePort();
  base = `http://127.0.0.1:${port}`;
  const env = envFor(port);
  const migrate = spawnSync(process.execPath, [BIN, "db", "migrate", "--config", join(APP, "cinder.config.ts")], { cwd: APP, env, encoding: "utf8", timeout: 50_000 });
  expect({ status: migrate.status, stderr: migrate.status ? migrate.stderr : "" }).toEqual({ status: 0, stderr: "" });
  child = spawn(process.execPath, [BIN, "serve", "--config", join(APP, "cinder.config.ts")], { cwd: APP, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout!.on("data", (d) => (output += d));
  child.stderr!.on("data", (d) => (output += d));
  await waitFor(async () => output.includes('"msg":"serve.ready"') && (await fetch(base + "/healthz")).ok, "cinder serve ready");
}, 60_000);

afterAll(async () => {
  if (webDb) await terminate(webDb).catch(() => {});
  if (webApp) await deleteApp(webApp).catch(() => {});
  await deleteAdminApp(adminApp).catch(() => {});
  if (child && child.exitCode === null) {
    const exited = new Promise((r) => child!.once("exit", r));
    child.kill("SIGTERM");
    await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  await db?.drop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("cinder serve: the wire role serves the official SDKs", () => {
  let uid = "";

  test("--roles all includes wire when CINDER_WIRE_PORT is set, and it answers on its own port", async () => {
    const ready = JSON.parse(output.split("\n").find((l) => l.includes('"msg":"serve.ready"'))!);
    expect(ready.roles).toEqual(["gateway", "wire", "database", "auth", "storage", "console"]);
    expect(ready.wire).toBe(`http://127.0.0.1:${wirePort}`);
    // The emulators' liveness answer, which tools probe.
    expect(await (await fetch(`http://127.0.0.1:${wirePort}/`)).text()).toBe("Ok\n");
  });

  test("firebase-admin writes and reads over gRPC with an admin token, and a wrong token is refused", async () => {
    const adb = getAdminFirestore(adminApp);
    adb.settings({ host: `127.0.0.1:${wirePort}`, ssl: false, customHeaders: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
    await adb.doc("notes/from-admin").set({ owner: "server", text: "hello from firebase-admin" });
    expect((await adb.doc("notes/from-admin").get()).data()).toEqual({ owner: "server", text: "hello from firebase-admin" });

    const other = initializeAdminApp({ projectId: PROJECT }, "serve-wire-bad-token");
    try {
      const bad = getAdminFirestore(other);
      bad.settings({ host: `127.0.0.1:${wirePort}`, ssl: false, customHeaders: { Authorization: "Bearer not-a-real-token" } });
      expect(await code(() => bad.doc("notes/from-admin").get())).toBe("16"); // UNAUTHENTICATED
    } finally {
      await deleteAdminApp(other);
    }
  });

  test("the firebase web SDK signs up through the Identity Toolkit and writes under the rules", async () => {
    webApp = initializeApp({ apiKey: "demo-key", projectId: PROJECT, storageBucket: "default" }, "serve-wire-web"); // leak-scan:allow synthetic bucket name in a test fixture
    const auth = getAuth(webApp);
    connectAuthEmulator(auth, `http://127.0.0.1:${wirePort}`, { disableWarnings: true });
    const cred = await createUserWithEmailAndPassword(auth, "grace@example.test", "correct-horse-battery");
    uid = cred.user.uid;
    expect(uid).toBeTruthy();

    webDb = getFirestore(webApp);
    connectFirestoreEmulator(webDb, "127.0.0.1", wirePort);
    await setDoc(doc(webDb, "notes", "mine"), { owner: uid, text: "written by the web SDK" });
    expect(await code(() => setDoc(doc(webDb!, "notes", "not-mine"), { owner: "someone-else", text: "x" }))).toBe("permission-denied");
    expect((await getDoc(doc(webDb, "notes", "from-admin"))).data()).toEqual({ owner: "server", text: "hello from firebase-admin" });

    // What the web SDK wrote is in the same database firebase-admin reads.
    const adb = getAdminFirestore(adminApp);
    expect((await adb.doc("notes/mine").get()).data()).toEqual({ owner: uid, text: "written by the web SDK" });
  });

  test("a web SDK listener sees a change firebase-admin makes", async () => {
    const seen: unknown[] = [];
    const unsub = onSnapshot(doc(webDb!, "notes", "from-admin"), (s) => seen.push(s.data()?.text));
    try {
      await waitFor(async () => seen.length >= 1, "first snapshot");
      await getAdminFirestore(adminApp).doc("notes/from-admin").update({ text: "changed by firebase-admin" });
      await waitFor(async () => seen.includes("changed by firebase-admin"), "listener update");
    } finally {
      unsub();
    }
  });

  test("a web SDK listener on a named database follows that database's own changes", async () => {
    const named = getFirestore(webApp!, "reports");
    connectFirestoreEmulator(named, "127.0.0.1", wirePort);
    const other = initializeAdminApp({ projectId: PROJECT }, "serve-wire-reports");
    const adb = getAdminFirestore(other, "reports");
    adb.settings({ host: `127.0.0.1:${wirePort}`, ssl: false, customHeaders: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
    await adb.doc("notes/r").set({ n: 1 });
    const seen: unknown[] = [];
    const unsub = onSnapshot(doc(named, "notes", "r"), (d) => seen.push(d.data()?.n));
    try {
      await waitFor(async () => seen.includes(1), "first snapshot of the named database");
      // The same path in the default database is another document and does not reach this listener.
      await getAdminFirestore(adminApp).doc("notes/r").set({ n: "default" });
      await adb.doc("notes/r").update({ n: 2 });
      await waitFor(async () => seen.includes(2), "listener update from the named database");
      expect(seen).toEqual([1, 2]);
    } finally {
      unsub();
      await terminate(named);
      await deleteAdminApp(other);
    }
  });

  test("the firebase web SDK uploads and downloads through Firebase Storage REST under storage.authorize", async () => {
    const storage = getStorage(webApp!);
    connectStorageEmulator(storage, "127.0.0.1", wirePort);
    await uploadString(ref(storage, `users/${uid}/hello.txt`), "hello storage", "raw", { contentType: "text/plain" });
    expect(new TextDecoder().decode(await getBytes(ref(storage, `users/${uid}/hello.txt`)))).toBe("hello storage");
    expect(await code(() => uploadString(ref(storage, "users/someone-else/x.txt"), "nope"))).toBe("storage/unauthorized");
  });

  test("firebase-admin getAuth() and getStorage() reach the admin APIs from CINDER_WIRE_ADMIN_FROM", async () => {
    process.env.FIREBASE_AUTH_EMULATOR_HOST = `127.0.0.1:${wirePort}`;
    process.env.FIREBASE_STORAGE_EMULATOR_HOST = `127.0.0.1:${wirePort}`;
    try {
      const auth = getAdminAuth(adminApp);
      const u = await auth.createUser({ email: "admin-made@example.com", password: "admin-made-1", displayName: "Made" });
      expect((await auth.getUserByEmail("admin-made@example.com")).uid).toBe(u.uid);
      await auth.setCustomUserClaims(u.uid, { role: "editor" });
      expect((await auth.getUser(u.uid)).customClaims).toEqual({ role: "editor" });

      const bucket = getAdminStorage(adminApp).bucket("default");
      await bucket.file("admin/report.txt").save("from firebase-admin", { contentType: "text/plain" });
      const [bytes] = await bucket.file("admin/report.txt").download();
      expect(bytes.toString()).toBe("from firebase-admin");
      const [files] = await bucket.getFiles({ prefix: "admin/" });
      expect(files.map((f) => f.name)).toEqual(["admin/report.txt"]);
    } finally {
      // firebase-admin copies FIREBASE_STORAGE_EMULATOR_HOST into STORAGE_EMULATOR_HOST (for @google-cloud/storage):
      // later test files in this process, and the processes they start, must not inherit any of them.
      delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
      delete process.env.FIREBASE_STORAGE_EMULATOR_HOST;
      delete process.env.STORAGE_EMULATOR_HOST;
    }
  });

  test("a second factor is asked for whatever the client: the native SDKs and Node send no Origin header", async () => {
    // Only a real server shows this: Better Auth leaves its Origin check out under NODE_ENV=test.
    const idtk = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
      const r = await fetch(`http://127.0.0.1:${wirePort}/identitytoolkit.googleapis.com/v1/${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
      return { status: r.status, json: (await r.json()) as any };
    };
    const email = "second-factor@example.com";
    const made = await idtk(
      `projects/${PROJECT}/accounts`,
      { email, password: "second-factor-1", emailVerified: true, mfaInfo: [{ phoneInfo: "+15555550142", mfaEnrollmentId: "phone-1" }] },
      { authorization: `Bearer ${ADMIN_TOKEN}` }
    );
    expect(made.status).toBe(200);
    const r = await idtk("accounts:signInWithPassword?key=k", { email, password: "second-factor-1", returnSecureToken: true });
    expect(r.json.error).toBeUndefined();
    expect(r.json.idToken).toBeUndefined();
    expect(r.json.mfaInfo).toMatchObject([{ mfaEnrollmentId: "phone-1" }]);
    expect(r.json.mfaPendingCredential).toBeTruthy();
  });

  test("the admin APIs refuse a user's ID token and an unknown bearer", async () => {
    const idToken = await getAuth(webApp!).currentUser!.getIdToken();
    for (const bearer of [idToken, "not-a-real-admin-token-" + "x".repeat(20)]) {
      const r = await fetch(`http://127.0.0.1:${wirePort}/identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts:lookup`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ email: ["admin-made@example.com"] }),
      });
      expect(r.status).toBe(403);
    }
  });

  test("a normal server takes no emulator credentials: unsigned tokens, owner, and the emulator endpoints", async () => {
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: `http://127.0.0.1:${new URL(base).port}`, aud: PROJECT, iat: now, exp: now + 3600, auth_time: now, sub: uid, user_id: uid };
    // What the emulators accept: `alg: none`, and any other algorithm with a signature nobody checks.
    const forged = [`${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.`, `${b64({ alg: "EdDSA", typ: "JWT" })}.${b64(claims)}.${"A".repeat(86)}`];
    const wire = `http://127.0.0.1:${wirePort}`;
    const status = async (url: string, init: RequestInit = {}) => (await fetch(url, init)).status;
    const bearer = (t: string) => ({ headers: { authorization: `Bearer ${t}` } });
    const docUrl = `${wire}/v1/projects/${PROJECT}/databases/(default)/documents/notes/mine`;
    const real = await getAuth(webApp!).currentUser!.getIdToken();
    // The gateway's WebSocket: "ready", or the close code.
    const gatewayHello = (token: string) =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(`${base.replace("http", "ws")}/docstore/ws`);
        ws.onopen = () => ws.send(JSON.stringify({ t: "hello", token }));
        ws.onmessage = (m) => {
          if (JSON.parse(String(m.data)).t !== "ready") return; // an error message precedes the close
          resolve("ready");
          ws.close();
        };
        ws.onclose = (c) => resolve(`closed ${c.code}`);
      });
    expect(await gatewayHello(real)).toBe("ready");
    expect(await status(docUrl, bearer(real))).toBe(200);
    for (const t of [...forged, "owner"]) {
      expect({ t, firestore: await status(docUrl, bearer(t)) }).toEqual({ t, firestore: 401 });
      expect([401, 403]).toContain(await status(`${wire}/v0/b/default/o/${encodeURIComponent(`users/${uid}/hello.txt`)}`, { headers: { authorization: `Firebase ${t}` } }));
      expect({ t, gateway: await gatewayHello(t) }).toEqual({ t, gateway: "closed 4401" });
      expect(await status(`http://127.0.0.1:${rtdbPort}/x.json?ns=demo-rtdb`, bearer(t))).toBe(401);
      expect(await status(`http://127.0.0.1:${rtdbPort}/.settings/rules.json?ns=demo-rtdb`, { method: "PUT", body: '{"rules":{".read":true}}', ...bearer(t) })).toBe(401);
    }
    // Sign-in and account lookups with forged tokens, on the API the web SDK uses.
    const idtk = (method: string, body: unknown) =>
      fetch(`${wire}/identitytoolkit.googleapis.com/v1/accounts:${method}?key=k`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const custom = `${b64({ alg: "none", typ: "JWT" })}.${b64({ uid, iat: now, exp: now + 3600, iss: "firebase-auth-emulator@example.com", sub: "firebase-auth-emulator@example.com", aud: "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit" })}.`;
    for (const token of [custom, JSON.stringify({ uid })]) expect((await idtk("signInWithCustomToken", { token, returnSecureToken: true })).status).toBe(400);
    for (const idToken of forged) expect((await idtk("lookup", { idToken })).status).toBe(400);
    const idp = await idtk("signInWithIdp", { postBody: `id_token=${encodeURIComponent(JSON.stringify({ sub: "g1", email: "grace@example.test", email_verified: true }))}&providerId=google.com`, requestUri: "http://localhost", returnSecureToken: true });
    expect(idp.status).toBeGreaterThanOrEqual(400);
    // The emulators' admin endpoints do nothing here.
    for (const [method, path] of [
      ["DELETE", `/emulator/v1/projects/${PROJECT}/databases/(default)/documents`],
      ["PUT", `/emulator/v1/projects/${PROJECT}:securityRules`],
      ["DELETE", `/emulator/v1/projects/${PROJECT}/accounts`],
      ["GET", `/emulator/v1/projects/${PROJECT}/oobCodes`],
      ["GET", `/emulator/v1/projects/${PROJECT}/verificationCodes`],
      ["PUT", "/internal/setRules"],
    ]) expect({ path, ok: (await fetch(wire + path, { method })).ok }).toEqual({ path, ok: false });
    expect(await status(docUrl, bearer(real))).toBe(200);
  });
});
