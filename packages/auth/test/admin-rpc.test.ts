// firebase-admin/auth over HTTP: RemoteAuth -> createAuthAdminRpcHandler -> admin Auth on Postgres.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RemoteAuth, createAuthAdminRpcHandler } from "../src/admin-rpc";
import { verifyCustomToken, customTokenKey } from "../src/shared";
import { api, idTokenFor, startHarness, SECRET, type Harness } from "./helpers";

const KEY = "s".repeat(48);
let h: Harness;
let rpcServer: ReturnType<typeof Bun.serve>;
let remote: RemoteAuth;

beforeAll(async () => {
  h = await startHarness();
  rpcServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createAuthAdminRpcHandler({ auth: h.admin as any, serverKey: KEY, onError: () => {} }) });
  remote = new RemoteAuth({ url: `http://127.0.0.1:${rpcServer.port}`, serverKey: KEY });
});
afterAll(async () => {
  rpcServer?.stop(true);
  await h?.close();
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e: any) {
    return e.code;
  }
  return "no-error";
}

describe("admin rpc", () => {
  test("user CRUD keeps firebase-admin shapes and error codes", async () => {
    const u = await remote.createUser({ uid: "rpcUser0001", email: "Rpc@Example.com", password: "pw-123456", displayName: "R" });
    expect(u.uid).toBe("rpcUser0001");
    expect(u.email).toBe("rpc@example.com");
    expect(JSON.parse(JSON.stringify(u)).uid).toBe("rpcUser0001");
    expect(typeof u.metadata.creationTime).toBe("string");
    expect((await remote.getUserByEmail("rpc@example.com")).uid).toBe("rpcUser0001");
    expect((await remote.updateUser("rpcUser0001", { displayName: "R2" })).displayName).toBe("R2");
    await remote.setCustomUserClaims("rpcUser0001", { ownerId: "w1" });
    expect((await remote.getUser("rpcUser0001")).customClaims).toEqual({ ownerId: "w1" });
    expect(await code(remote.createUser({ email: "rpc@example.com" }))).toBe("auth/email-already-exists");
    expect(await code(remote.getUser("nobody"))).toBe("auth/user-not-found");
  });

  test("ID tokens verify remotely, custom tokens are signed by the server", async () => {
    const r = await api(h, "/sign-in/email", { body: { email: "rpc@example.com", password: "pw-123456" } });
    const idToken = await idTokenFor(h, r.token!);
    const decoded = await remote.verifyIdToken(idToken, true);
    expect(decoded.uid).toBe("rpcUser0001");
    expect(await code(remote.verifyIdToken("garbage"))).toBe("auth/argument-error");
    const ct = await remote.createCustomToken("rpcUser0001", { role: "client" });
    const v = await verifyCustomToken(customTokenKey({ BETTER_AUTH_SECRET: SECRET }), ct);
    expect(v).toEqual({ uid: "rpcUser0001", claims: { role: "client" } });
    await remote.deleteUser("rpcUser0001");
    expect(await code(remote.getUser("rpcUser0001"))).toBe("auth/user-not-found");
  });

  test("rejects a wrong key and unknown methods", async () => {
    const bad = new RemoteAuth({ url: `http://127.0.0.1:${rpcServer.port}`, serverKey: "x".repeat(48) });
    expect(await code(bad.getUser("a"))).toBe("auth/unauthenticated");
    const res = await fetch(`http://127.0.0.1:${rpcServer.port}/admin/v1/rpc`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ method: "constructor", args: [] }),
    });
    expect(res.status).toBe(400);
  });
});

describe("getAuth() picks the remote", () => {
  test("CINDER_AUTH_REMOTE_URL wins over a generic DATABASE_URL (an app env often carries an unrelated one)", async () => {
    const saved = { r: process.env.CINDER_AUTH_REMOTE_URL, d: process.env.DATABASE_URL, a: process.env.CINDER_AUTH_DATABASE_URL, k: process.env.CINDER_AUTH_SERVER_KEY };
    try {
      process.env.CINDER_AUTH_REMOTE_URL = "http://127.0.0.1:1";
      process.env.CINDER_AUTH_SERVER_KEY = KEY;
      process.env.DATABASE_URL = "postgres://unrelated.invalid:5432/other";
      delete process.env.CINDER_AUTH_DATABASE_URL;
      const admin = await import("../src/admin");
      admin.configureAuth({});
      expect(admin.getAuth({ name: "remote-pick" })).toBeInstanceOf(RemoteAuth);
      // An explicit auth database still means a direct connection.
      process.env.CINDER_AUTH_DATABASE_URL = "postgres://127.0.0.1:1/auth";
      admin.configureAuth({});
      expect(admin.getAuth({ name: "remote-pick-2" })).not.toBeInstanceOf(RemoteAuth);
    } finally {
      for (const [k, v] of [["CINDER_AUTH_REMOTE_URL", saved.r], ["DATABASE_URL", saved.d], ["CINDER_AUTH_DATABASE_URL", saved.a], ["CINDER_AUTH_SERVER_KEY", saved.k]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      (await import("../src/admin")).configureAuth({});
    }
  });
});
