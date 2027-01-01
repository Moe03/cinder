// Security: the wire server enforces cinder's policy, auth tokens and gateway flags on both transports, the same
// way the WebSocket gateway does. Needs Postgres (skips without it); no emulator involved.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import http2 from "node:http2";
import { pgGate } from "@cinderdb/core/testing";
import { initializeApp, deleteApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { startCinder, ADMIN_TOKEN, type Cinder } from "./harness";
import type { PolicyLike, WireAuditEvent } from "../index";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });

// users/{uid}: owner only, `secret` redacted for everyone else. public/*: anyone reads, signed-in users write.
// Collection queries on public are allowed; nothing else.
const policy: PolicyLike = {
  async check(ctx, access, target) {
    const path = typeof target === "string" ? target : (target as any).parent;
    const seg = String(path).split("/");
    if (seg[0] === "users") return ctx.uid != null && seg[1] === ctx.uid;
    if (seg[0] === "public") return access !== "write" || true;
    if (seg[0] === "grp") return true;
    return false;
  },
  async redact(path, data) {
    if (!path.startsWith("public/")) return data;
    const { secret, ...rest } = data;
    return rest;
  },
};

const ROOT = "/v1/projects/demo-wire/databases/(default)/documents";

describe("wire security", () => {
  let c: Cinder;
  let base: string;
  const audit: WireAuditEvent[] = [];
  beforeAll(async () => {
    c = await startCinder({
      policy,
      authenticate: async (token) => {
        if (token === "alice") return { uid: "alice", claims: {} };
        if (token === "bob") return { uid: "bob", claims: {} };
        if (token === "expired") return { uid: "alice", claims: {}, expiresAt: Date.now() - 3_600_000 };
        return null;
      },
      onAudit: (e) => audit.push(e),
    });
    base = `http://127.0.0.1:${c.port}`;
    await c.wire.firestore.commit(
      await c.wire.firestore.caller({ headers: { authorization: `Bearer ${ADMIN_TOKEN}` }, transport: "rest" }),
      {
        database: "projects/demo-wire/databases/(default)",
        writes: [
          { update: { name: `projects/demo-wire/databases/(default)/documents/users/alice`, fields: { n: { integerValue: "1" } } } },
          { update: { name: `projects/demo-wire/databases/(default)/documents/public/p1`, fields: { a: { integerValue: "1" }, secret: { stringValue: "s" } } } },
          { update: { name: `projects/demo-wire/databases/(default)/documents/x/y/grp/g1`, fields: { a: { integerValue: "1" } } } },
          { update: { name: `projects/demo-wire/databases/(default)/documents/hidden/h`, fields: { a: { integerValue: "1" } } } },
        ],
      } as any
    );
  });
  afterAll(async () => {
    await c?.close();
  });

  const rest = async (method: string, path: string, token?: string, body?: unknown) => {
    const r = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, json: (await r.json().catch(() => null)) as any };
  };

  test("an owner reads their document; another user and anonymous are denied", async () => {
    expect((await rest("GET", `${ROOT}/users/alice`, "alice")).status).toBe(200);
    const bob = await rest("GET", `${ROOT}/users/alice`, "bob");
    expect(bob.status).toBe(403);
    expect(bob.json.error.status).toBe("PERMISSION_DENIED");
    expect((await rest("GET", `${ROOT}/users/alice`)).status).toBe(403);
    expect(audit.some((e) => e.kind === "denied" && e.uid === "bob" && e.paths.includes("users/alice"))).toBe(true);
  });

  test("invalid and expired tokens are UNAUTHENTICATED, never anonymous", async () => {
    for (const t of ["nope", "expired"]) {
      const r = await rest("GET", `${ROOT}/public/p1`, t);
      expect(r.status).toBe(401);
      expect(r.json.error.status).toBe("UNAUTHENTICATED");
    }
  });

  test("redact hides fields from end users but not from the admin token", async () => {
    const u = await rest("GET", `${ROOT}/public/p1`, "alice");
    expect(Object.keys(u.json.fields)).toEqual(["a"]);
    const q = await rest("POST", `${ROOT}:runQuery`, "alice", { structuredQuery: { from: [{ collectionId: "public" }] } });
    expect(Object.keys(q.json[0].document.fields)).toEqual(["a"]);
    const a = await rest("GET", `${ROOT}/public/p1`, ADMIN_TOKEN);
    expect(Object.keys(a.json.fields).sort()).toEqual(["a", "secret"]);
  });

  test("anonymous writes are refused even when the policy allows them", async () => {
    const w = { writes: [{ update: { name: "projects/demo-wire/databases/(default)/documents/public/anon", fields: {} } }] };
    expect((await rest("POST", `${ROOT}:commit`, undefined, w)).status).toBe(403);
    expect((await rest("POST", `${ROOT}:commit`, "alice", w)).status).toBe(200);
  });

  test("a commit with one denied write writes nothing", async () => {
    const r = await rest("POST", `${ROOT}:commit`, "alice", {
      writes: [
        { update: { name: "projects/demo-wire/databases/(default)/documents/users/alice", fields: { n: { integerValue: "2" } } } },
        { update: { name: "projects/demo-wire/databases/(default)/documents/users/bob", fields: { n: { integerValue: "2" } } } },
      ],
    });
    expect(r.status).toBe(403);
    expect((await rest("GET", `${ROOT}/users/alice`, "alice")).json.fields.n).toEqual({ integerValue: "1" });
  });

  test("collection-group queries need allowCollectionGroupList", async () => {
    const r = await rest("POST", `${ROOT}:runQuery`, "alice", { structuredQuery: { from: [{ collectionId: "grp", allDescendants: true }] } });
    expect(r.status).toBe(403);
    const a = await rest("POST", `${ROOT}:runQuery`, ADMIN_TOKEN, { structuredQuery: { from: [{ collectionId: "grp", allDescendants: true }] } });
    expect(a.json.length).toBe(1);
  });

  test("listCollectionIds and partitionQuery are admin-only", async () => {
    expect((await rest("POST", `${ROOT}:listCollectionIds`, "alice", {})).status).toBe(403);
    const a = await rest("POST", `${ROOT}:listCollectionIds`, ADMIN_TOKEN, {});
    expect(a.json.collectionIds.sort()).toEqual(["hidden", "public", "users", "x"]);
    expect((await rest("POST", `${ROOT}:partitionQuery`, "alice", { structuredQuery: { from: [{ collectionId: "grp", allDescendants: true }] }, partitionCount: "2" })).status).toBe(403);
  });

  test("gRPC: firebase-admin with an end-user token is judged by the policy, reads and listeners alike", async () => {
    delete process.env.FIRESTORE_EMULATOR_HOST;
    const app = initializeApp({ projectId: "demo-wire" }, `sec-${Date.now()}`);
    const db = getFirestore(app);
    db.settings({ host: `127.0.0.1:${c.port}`, ssl: false, customHeaders: { Authorization: "Bearer bob" } });
    try {
      const err = await db.doc("users/alice").get().then(() => null, (e) => e);
      expect(err?.code).toBe(7);
      expect((await db.doc("public/p1").get()).data()).toEqual({ a: 1 });
      const listenErr = await new Promise<any>((resolve) => {
        const un = db.doc("hidden/h").onSnapshot(() => resolve(null), (e) => resolve(e));
        setTimeout(() => (un(), resolve("timeout")), 8000);
      });
      // firebase-admin surfaces a target REMOVE with a cause as a plain Error (no .code); the emulator does the same.
      expect(String(listenErr?.message)).toBe("Error 7: Missing or insufficient permissions.");
      const werr = await db.doc("users/alice").set({ hacked: true }).then(() => null, (e) => e);
      expect(werr?.code).toBe(7);
    } finally {
      await db.terminate();
      await deleteApp(app);
    }
  }, 30_000);

  test("gRPC: an unknown method is answered UNIMPLEMENTED (it used to end the process), a pipeline as by a Standard edition database", async () => {
    const session = http2.connect(base);
    const call = (path: string) =>
      new Promise<string[]>((resolve, reject) => {
        const req = session.request({ ":method": "POST", ":path": path, "content-type": "application/grpc", te: "trailers" });
        req.on("error", reject);
        req.on("response", (h) => resolve([String(h["grpc-status"]), decodeURIComponent(String(h["grpc-message"]))]));
        req.end();
      });
    expect(await call("/google.firestore.v1.Firestore/Nope")).toEqual(["12", "Method not found: /google.firestore.v1.Firestore/Nope"]);
    const [status, message] = await call("/google.firestore.v1.Firestore/ExecutePipeline");
    expect(status).toBe("9");
    expect(message).toContain("only allowed on ENTERPRISE mode");
    session.close();
    expect((await fetch(base)).status).toBe(200);
  });

  test("allowAnonymous: false requires a token", async () => {
    const strict = await startCinder({ policy, authenticate: async () => null, allowAnonymous: false });
    try {
      const r = await fetch(`http://127.0.0.1:${strict.port}${ROOT}/public/p1`);
      expect(r.status).toBe(401);
    } finally {
      await strict.close();
    }
  });
});
