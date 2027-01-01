// Security: the gateway runs the policy's redact() on every document it sends.
// A team member session must never receive teams/{id}.secrets, inviteToken or members/{id}.password,
// through get, query, a doc listener, a query listener (initial snapshot and change events), or the
// resume replay. Synthetic data, throwaway database.

import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import WebSocket from "ws";
import { ChangeFeed } from "../changefeed";
import { SubscriptionHub } from "../subscriptions";
import { createPgGatewayStore, startStandaloneGateway } from "../gateway";
import { createPolicy, someConstraintAllows, type PolicyContext, type Rule } from "@cinderdb/policy";
import { createTestDb, fallbackCommit, fallbackEngine, sleep, waitFor, writeDoc, type TestDb } from "./helpers";
import { pgGate } from "@cinderdb/core/testing";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

let db: TestDb;
let feed: ChangeFeed;
let hub: SubscriptionHub;
let gw: Awaited<ReturnType<typeof startStandaloneGateway>>;

const CTX: Record<string, PolicyContext> = {
  member: { uid: "m1", claims: { email: "m@example.com" } },
  owner: { uid: "o1", claims: { email: "owner@example.com" } },
};

// Teams: the owner and members read the team; `secrets` is hidden from everyone, invite tokens from members.
// Members: readable by the member and by the team; `password` is hidden from everyone.
const RULES: Rule[] = [
  {
    name: "teams",
    pattern: "teams/{teamId}",
    read: (r, d) => !!d && !!r.v.uid && (d.ownerId === r.v.uid || (Array.isArray(d.members) && d.members.includes(r.v.uid))),
    hidden: (r, d) => (d.ownerId === r.v.uid ? ["secrets"] : ["secrets", "inviteToken", "backupTokens"]),
    secretFields: ["secrets", "inviteToken", "backupTokens"],
  },
  {
    name: "members",
    pattern: "members/{memberId}",
    read: async (r, d) => !!d && (d.ID === r.v.uid || (await r.L.get(`teams/${d.teamId}`))?.ownerId === r.v.uid),
    list: async (r) =>
      (await someConstraintAllows(r.spec, "ID", (v) => !!r.v.uid && v === r.v.uid)) ||
      (await someConstraintAllows(r.spec, "teamId", async (t) => typeof t === "string" && (await r.L.get(`teams/${t}`))?.ownerId === r.v.uid)),
    hidden: () => ["password"],
    secretFields: ["password"],
  },
];

const SECRET_MARKERS = ["sk-SECRET", "ws-SECRET", "pw-SECRET", "extra-SECRET"];

beforeAll(async () => {
  db = await createTestDb(20);
  feed = new ChangeFeed({ pool: db.pool, listen: db.url, onError: () => {} });
  await feed.start();
  hub = new SubscriptionHub({ feed, engine: fallbackEngine, debounceMs: 10 });
  const policy = createPolicy({
    rules: RULES,
    data: {
      async getDoc(path: string) {
        const r = await db.pool.query("select data from docstore_docs where path = $1 and not deleted", [path]);
        return r.rows.length ? r.rows[0].data : null;
      },
    },
  });
  await writeDoc(db.pool, "teams/t1", {
    ownerId: "o1",
    members: ["m1"],
    inviteToken: "ws-SECRET",
    backupTokens: ["extra-SECRET"],
    secrets: { apiKey: "sk-SECRET" },
    name: "Team",
  });
  await writeDoc(db.pool, "members/m1", { ID: "m1", teamId: "t1", email: "m@example.com", password: "pw-SECRET", name: "C" });
  gw = await startStandaloneGateway({
    hub,
    store: createPgGatewayStore({ pool: db.pool, engine: fallbackEngine, commitWrites: fallbackCommit(db.pool) }),
    authenticate: async (token) => (token && CTX[token] ? CTX[token] : null),
    policy,
    sessionTtlMs: 5000,
    onError: () => {},
  });
});

afterAll(async () => {
  await gw?.close();
  hub?.close();
  await feed?.stop();
  await db?.drop();
});

class C {
  msgs: any[] = [];
  raw: string[] = [];
  private seq = 0;
  constructor(public ws: WebSocket) {
    ws.on("message", (d) => {
      this.raw.push(d.toString());
      this.msgs.push(JSON.parse(d.toString()));
    });
    ws.on("error", () => {});
  }
  static async open(): Promise<C> {
    const c = new C(new WebSocket(gw.url));
    await new Promise<void>((res, rej) => (c.ws.once("open", () => res()), c.ws.once("error", rej)));
    return c;
  }
  send(m: any) {
    this.ws.send(JSON.stringify(m));
  }
  async next(pred: (m: any) => boolean, what = "message"): Promise<any> {
    let found: any;
    await waitFor(() => (found = this.msgs.find(pred)) !== undefined, 3000, what);
    return found;
  }
  async req(m: any) {
    const id = `r${++this.seq}`;
    this.send({ ...m, id });
    return this.next((x) => x.t === "res" && x.id === id, `reply to ${m.t}`);
  }
  async hello(token: string, extra: any = {}) {
    this.send({ t: "hello", token, ...extra });
    return this.next((m) => m.t === "ready" || m.t === "error", "ready");
  }
}

function assertNoSecrets(c: C) {
  for (const r of c.raw) for (const s of SECRET_MARKERS) expect(r.includes(s)).toBe(false);
  for (const r of c.raw) {
    for (const k of ["inviteToken", "password", "\"secrets\"", "backupTokens"]) expect(r.includes(k)).toBe(false);
  }
}

describe("gateway redaction (createPolicy)", () => {
  test("a team member never receives hidden fields: get, query, listeners, change events, resume replay", async () => {
    const c = await C.open();
    const ready = await c.hello("member");
    expect(ready.t).toBe("ready");

    const u = await c.req({ t: "get", path: "teams/t1" });
    expect(u.ok).toBe(true);
    expect(u.doc.data.name).toBe("Team");
    const cl = await c.req({ t: "get", path: "members/m1" });
    expect(cl.doc.data.name).toBe("C");
    const q = await c.req({ t: "query", spec: { parent: "members", where: [{ field: "ID", op: "==", value: "m1" }], orderBy: [] } });
    expect(q.ok).toBe(true);
    expect(q.docs.map((d: any) => d.data.name)).toEqual(["C"]);
    const sel = await c.req({
      t: "query",
      spec: { parent: "members", where: [{ field: "ID", op: "==", value: "m1" }], orderBy: [], select: ["name", "password"] },
    });
    expect(sel.docs[0].data).toEqual({ name: "C" });

    c.send({ t: "sub", id: "du", kind: "doc", path: "teams/t1" });
    c.send({ t: "sub", id: "dc", kind: "doc", path: "members/m1" });
    c.send({ t: "sub", id: "qc", kind: "query", spec: { parent: "members", where: [{ field: "ID", op: "==", value: "m1" }], orderBy: [] } });
    const iu = await c.next((m) => m.t === "snap" && m.id === "du", "users initial");
    expect(iu.doc.data.name).toBe("Team");
    await c.next((m) => m.t === "snap" && m.id === "dc", "member initial");
    const iq = await c.next((m) => m.t === "snap" && m.id === "qc", "query initial");
    expect(iq.changes[0].doc.data.name).toBe("C");

    // Change events.
    await writeDoc(db.pool, "teams/t1", {
      ownerId: "o1",
      members: ["m1"],
      inviteToken: "ws-SECRET",
      secrets: { apiKey: "sk-SECRET" },
      name: "Team 2",
    });
    await writeDoc(db.pool, "members/m1", { ID: "m1", teamId: "t1", password: "pw-SECRET", name: "C2" });
    await c.next((m) => m.t === "snap" && m.id === "du" && m.doc?.data?.name === "Team 2", "users change");
    await c.next((m) => m.t === "snap" && m.id === "qc" && m.changes.some((x: any) => x.doc.data.name === "C2"), "query change");
    const lastSeen = Math.max(...c.msgs.filter((m) => m.t === "snap").map((m) => Number(m.version)));
    const versions: Record<string, number> = {};
    for (const m of c.msgs) if (m.t === "snap") versions[m.id] = Math.max(versions[m.id] ?? 0, Number(m.version));
    assertNoSecrets(c);

    // Resume replay: changes while parked, and a resume from older versions (frames lost in flight).
    c.ws.terminate();
    await waitFor(() => gw.gateway.stats.parkedSessions >= 1, 2000, "parked");
    await writeDoc(db.pool, "members/m1", { ID: "m1", teamId: "t1", password: "pw-SECRET", name: "C3" });
    await writeDoc(db.pool, "teams/t1", { ownerId: "o1", members: ["m1"], inviteToken: "ws-SECRET", secrets: { apiKey: "sk-SECRET" }, name: "Team 3" });
    await sleep(150);
    const c2 = await C.open();
    const resume = { du: versions.du - 1, dc: versions.dc - 1, qc: versions.qc - 1 };
    const r2 = await c2.hello("member", { sessionId: ready.sessionId, resume });
    expect(r2.sessionId).toBe(ready.sessionId);
    expect([...r2.resumed].sort()).toEqual(["dc", "du", "qc"]);
    await c2.next((m) => m.t === "snap" && m.id === "qc" && m.changes.some((x: any) => x.doc.data.name === "C3"), "replayed query change");
    await c2.next((m) => m.t === "snap" && m.id === "du" && m.doc?.data?.name === "Team 3", "replayed users change");
    expect(c2.msgs.some((m) => m.t === "snap" && Number(m.version) <= lastSeen)).toBe(true); // older frames were replayed too
    assertNoSecrets(c2);
    c2.ws.terminate();
  });

  test("the team owner still gets inviteToken, but never secrets or password", async () => {
    const c = await C.open();
    await c.hello("owner");
    const u = await c.req({ t: "get", path: "teams/t1" });
    expect(u.doc.data.inviteToken).toBe("ws-SECRET");
    expect(u.doc.data.secrets).toBeUndefined();
    const cl = await c.req({ t: "get", path: "members/m1" });
    expect(cl.doc.data.password).toBeUndefined();
    c.send({ t: "sub", id: "q", kind: "query", spec: { parent: "members", where: [{ field: "teamId", op: "==", value: "t1" }], orderBy: [] } });
    const s = await c.next((m) => m.t === "snap" && m.id === "q", "initial");
    expect(s.changes[0].doc.data.password).toBeUndefined();
    c.ws.terminate();
  });

  test("a redact failure fails the request and ends the listener instead of sending raw data", async () => {
    const failing = await startStandaloneGateway({
      hub,
      store: createPgGatewayStore({ pool: db.pool, engine: fallbackEngine, commitWrites: fallbackCommit(db.pool) }),
      authenticate: async (token) => (token && CTX[token] ? CTX[token] : null),
      policy: {
        check: async () => true,
        redact: async () => {
          throw new Error("loader down");
        },
      },
      onError: () => {},
    });
    try {
      const ws = new WebSocket(failing.url);
      const c = new C(ws);
      await new Promise<void>((res) => ws.once("open", () => res()));
      await c.hello("member");
      const r = await c.req({ t: "get", path: "members/m1" });
      expect(r.ok).toBe(false);
      c.send({ t: "sub", id: "d", kind: "doc", path: "members/m1" });
      const e = await c.next((m) => m.t === "res" && m.id === "d", "sub error");
      expect(e.ok).toBe(false);
      expect(c.msgs.some((m) => m.t === "snap")).toBe(false);
      assertNoSecrets(c);
      ws.terminate();
    } finally {
      await failing.close();
    }
  });
});
