// End to end: migrate a throwaway local database, start the standalone server, then use it as a browser (WebSocket,
// policy-checked) and as a trusted server (REST, key-checked). Synthetic data only.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import WebSocket from "ws";
import { createPolicy, type Rule } from "@cinderdb/policy";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import { blogRules } from "../../../policy/examples/blog-policy";
import { createCinderServer, migrate, type CinderServer } from "../server";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const KEY = "k".repeat(40);
let db: TestDb;
let srv: CinderServer;
let base = "";
const quiet = () => {};

beforeAll(async () => {
  db = await createTestDb();
  await migrate(db.pool, { log: quiet });
  srv = await createCinderServer({
    pool: db.pool,
    listen: db.url,
    serverKey: KEY,
    policy: (data) => createPolicy({ rules: blogRules, data }),
    // Test tokens: "user:<uid>". A real server verifies a signed token here.
    authenticate: async (token) => (token?.startsWith("user:") ? { uid: token.slice(5), claims: {} } : null),
    log: quiet,
  });
  base = (await srv.listen(0)).url;
});

afterAll(async () => {
  await srv?.close();
  await db?.drop();
});

const rest = (path: string, body?: unknown, key: string | null = KEY) =>
  fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...(key ? { "x-docstore-key": key } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

class Client {
  msgs: any[] = [];
  private n = 0;
  constructor(public ws: WebSocket) {
    ws.on("message", (d) => this.msgs.push(JSON.parse(d.toString())));
    ws.on("error", () => {});
  }
  static async open(): Promise<Client> {
    const c = new Client(new WebSocket(base.replace("http", "ws") + "/docstore/ws"));
    await new Promise<void>((res, rej) => (c.ws.once("open", () => res()), c.ws.once("error", rej)));
    return c;
  }
  async next(pred: (m: any) => boolean, ms = 3000): Promise<any> {
    const t0 = Date.now();
    for (;;) {
      const m = this.msgs.find(pred);
      if (m) return m;
      if (Date.now() - t0 > ms) throw new Error("timeout waiting for message");
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  async req(m: any) {
    const id = `r${++this.n}`;
    this.ws.send(JSON.stringify({ ...m, id }));
    return this.next((x) => x.t === "res" && x.id === id);
  }
}

describe("cinder server", () => {
  test("requires a policy and an authenticate hook", async () => {
    await expect(createCinderServer({ pool: db.pool, listen: db.url, authenticate: async () => null } as any)).rejects.toThrow(/policy/);
    await expect(createCinderServer({ pool: db.pool, listen: db.url, policy: { check: async () => true } } as any)).rejects.toThrow(/authenticate/);
  });

  test("healthz", async () => {
    const r = await fetch(base + "/healthz");
    expect(r.status).toBe(200);
    expect((await r.json()).ok).toBe(true);
  });

  test("REST needs the key", async () => {
    expect((await rest("/docstore/v1/doc?path=posts/p1", undefined, null)).status).toBe(401);
    expect((await rest("/docstore/v1/doc?path=posts/p1", undefined, "x".repeat(40))).status).toBe(401);
  });

  test("REST writes, browsers read through the policy and get live updates", async () => {
    const w = await rest("/docstore/v1/commit", {
      ops: [
        { op: "set", path: "posts/p1", data: { authorId: "alice", published: true, title: "Hello" } },
        { op: "set", path: "posts/p2", data: { authorId: "alice", published: false, title: "Draft" } },
        { op: "set", path: "users/alice", data: { name: "Alice", apiKey: "secret-key" } },
      ],
    });
    expect(w.status).toBe(200);

    const bob = await Client.open();
    bob.ws.send(JSON.stringify({ t: "hello", token: "user:bob" }));
    expect(await bob.next((m) => m.t === "ready")).toMatchObject({ uid: "bob" });
    expect((await bob.req({ t: "get", path: "posts/p1" })).doc.data.title).toBe("Hello");
    expect(await bob.req({ t: "get", path: "posts/p2" })).toMatchObject({ ok: false, code: "permission-denied" });
    expect(await bob.req({ t: "get", path: "users/alice" })).toMatchObject({ ok: false, code: "permission-denied" });
    const q = await bob.req({ t: "query", spec: { parent: "posts", where: [{ field: "published", op: "==", value: true }], orderBy: [] } });
    expect(q.docs.map((d: any) => d.path)).toEqual(["posts/p1"]);

    const alice = await Client.open();
    alice.ws.send(JSON.stringify({ t: "hello", token: "user:alice" }));
    await alice.next((m) => m.t === "ready");
    const me = await alice.req({ t: "get", path: "users/alice" });
    expect(me.doc.data).toEqual({ name: "Alice" }); // apiKey is write-only

    bob.ws.send(JSON.stringify({ t: "sub", id: "s1", kind: "doc", path: "posts/p1" }));
    await bob.next((m) => m.t === "snap" && m.id === "s1");
    await rest("/docstore/v1/commit", { ops: [{ op: "update", path: "posts/p1", data: { title: "Hello again" } }] });
    await bob.next((m) => m.t === "snap" && m.id === "s1" && m.doc?.data?.title === "Hello again");

    // Browser writes go through the policy too.
    expect(await bob.req({ t: "write", ops: [{ op: "update", path: "posts/p1", data: { title: "hijack" } }] })).toMatchObject({ ok: false });
    expect(await alice.req({ t: "write", ops: [{ op: "update", path: "posts/p1", data: { title: "edited" } }] })).toMatchObject({ ok: true });
    bob.ws.close();
    alice.ws.close();
  });

  test("repeating an allowed op in one batch cannot add up to a change the rules refuse", async () => {
    await rest("/docstore/v1/commit", { ops: [{ op: "set", path: "posts/p9", data: { authorId: "alice", published: true, title: "t" } }] });
    const alice = await Client.open();
    alice.ws.send(JSON.stringify({ t: "hello", token: "user:alice" }));
    await alice.next((m) => m.t === "ready");
    // The posts rule keeps authorId; a batch that sets it away and back is judged on the final state (allowed),
    // one that ends with another author is refused even though its last op alone would look fine.
    const ok = await alice.req({ t: "write", ops: [{ op: "update", path: "posts/p9", data: { authorId: "bob" } }, { op: "update", path: "posts/p9", data: { authorId: "alice" } }] });
    expect(ok.ok).toBe(true);
    const bad = await alice.req({ t: "write", ops: [{ op: "update", path: "posts/p9", data: { title: "x" } }, { op: "update", path: "posts/p9", data: { authorId: "bob" } }] });
    expect(bad).toMatchObject({ ok: false, code: "permission-denied" });
    alice.ws.close();
  });

  test("a write is bound to what the policy read: a change in between is re-checked", async () => {
    let raced = false;
    const rules: Rule[] = [
      {
        name: "notes",
        pattern: "notes/{id}",
        create: async (r) => {
          const team = await r.L.get("teams/t1");
          const member = Array.isArray(team?.members) && team!.members.includes(r.v.uid);
          if (member && !raced) {
            raced = true;
            // A concurrent admin removes the caller between the check and the commit.
            await rest("/docstore/v1/commit", { ops: [{ op: "set", path: "teams/t1", data: { members: [] } }] });
          }
          return member;
        },
      },
    ];
    const srv2 = await createCinderServer({
      pool: db.pool,
      listen: db.url,
      policy: (data) => createPolicy({ rules, data }),
      authenticate: async (token) => (token?.startsWith("user:") ? { uid: token.slice(5), claims: {} } : null),
      log: quiet,
    });
    const url2 = (await srv2.listen(0)).url;
    try {
      await rest("/docstore/v1/commit", { ops: [{ op: "set", path: "teams/t1", data: { members: ["carl"] } }] });
      const ws = new WebSocket(url2.replace("http", "ws") + "/docstore/ws");
      const c = new Client(ws);
      await new Promise((r) => ws.once("open", r));
      ws.send(JSON.stringify({ t: "hello", token: "user:carl" }));
      await c.next((m) => m.t === "ready");
      expect(await c.req({ t: "write", ops: [{ op: "create", path: "notes/n1", data: { text: "hi" } }] })).toMatchObject({ ok: false, code: "permission-denied" });
      expect(raced).toBe(true);
      const r = await rest("/docstore/v1/doc?path=notes/n1");
      expect((await r.json()).doc).toBeNull();
      ws.close();
    } finally {
      await srv2.close();
    }
  });

  test("a rejected token closes the socket", async () => {
    const c = await Client.open();
    const closed = new Promise<number>((r) => c.ws.once("close", (code) => r(code)));
    c.ws.send(JSON.stringify({ t: "hello", token: "bogus" }));
    expect(await closed).toBe(4401);
  });
});
