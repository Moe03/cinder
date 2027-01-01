// Realtime on a per-server schema: the change feed, hub, gateway store and admin onSnapshot follow one docstore
// schema (docstore_eu_data for the "eu-data" database) while the default schema keeps its historical objects untouched.
// One throwaway Postgres database with the real core schema in public and in docstore_eu_data.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import WebSocket from "ws";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import { DocStore } from "@cinderdb/core/store";
import { closeDocstore, configureDocstore, getFirestore } from "..";
import { ChangeFeed, INSTALL_MARK, INSTALL_SQL, installChangeFeed, installMark, installSql, realtimeNames } from "@cinderdb/realtime/changefeed";
import { loadCoreEngine } from "@cinderdb/realtime/engine";
import { SubscriptionHub } from "@cinderdb/realtime/subscriptions";
import { createPgGatewayStore, startStandaloneGateway } from "@cinderdb/realtime/gateway";
import type { RawDoc } from "@cinderdb/realtime/types";

// Skipped, not failed, when no local Postgres is running.
const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const EU = "docstore_eu_data";
let db: TestDb;
let pub: DocStore;
let eu: DocStore;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, ms = 4000, what = "condition") {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(20);
  }
}

beforeAll(async () => {
  db = await createTestDb();
  pub = new DocStore(db.pool);
  eu = new DocStore(db.pool, { schema: EU });
  await pub.ensureSchema();
  await eu.ensureSchema();
  await installChangeFeed(db.pool);
  await installChangeFeed(db.pool, EU);
});

afterAll(async () => {
  await closeDocstore();
  await db?.drop();
});

describe("install SQL per schema", () => {
  test("the default schema keeps the exact historical SQL and marker", () => {
    // Marker of the INSTALL_SQL that is already installed in existing databases: a change here re-runs the install there (and every
    // process on an older release re-installs its own SQL when it starts, so ship a change to every service).
    // 2026-12-09: one notifying writer at a time, triggers created only when missing (changefeed.ts, "Wake-ups").
    // 2026-12-27: the read time functions (changefeed.ts, "Read times"); an install from the
    // older release upgrades in place, and a process of this release does not start on a database an older one re-installed.
    // 2026-12-27: the triggers ignore the online data upgrade (@cinderdb/core upgrade.ts); the older release's
    // functions and these work with either release's processes.
    expect(INSTALL_MARK).toBe("docstore-rt:8bbzl7:6342");
    expect(installSql("public")).toBe(INSTALL_SQL);
    expect(installMark()).toBe(INSTALL_MARK);
    expect(INSTALL_SQL).not.toContain("public.");
  });

  test("another schema gets qualified objects, its own channel, lock namespace and locked setting", () => {
    const n = realtimeNames(EU);
    const pubN = realtimeNames();
    expect(n.channel).not.toBe(pubN.channel);
    expect(n.lockNamespace).not.toBe(pubN.lockNamespace);
    expect(n.lockNamespace).toBeGreaterThan(0);
    expect(n.lockedGuc).not.toBe(pubN.lockedGuc);
    const sql = installSql(EU);
    expect(sql).toContain(`${EU}.docstore_docs`);
    expect(sql).toContain(`nextval('${EU}.docstore_version_seq')`);
    expect(sql).not.toMatch(/ on docstore_docs/);
    expect(installMark(EU)).not.toBe(INSTALL_MARK);
    expect(() => realtimeNames('x"; drop table y; --')).toThrow();
  });

  test("install is idempotent per schema and both schemas carry their own triggers", async () => {
    await installChangeFeed(db.pool, EU);
    const r = await db.pool.query(
      `select n.nspname s, count(*)::int c from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
        where c.relname = 'docstore_docs' and t.tgname like 'docstore_rt_%' group by 1 order by 1`
    );
    expect(r.rows).toEqual([
      { s: EU, c: 2 },
      { s: "public", c: 2 },
    ]);
  });
});

describe("change feed per schema", () => {
  test("each feed sees only its own schema's writes, in order, also from one transaction writing both", async () => {
    const euFeed = new ChangeFeed({ pool: db.pool, listen: db.url, schema: EU, install: false, onError: () => {} });
    const pubFeed = new ChangeFeed({ pool: db.pool, listen: db.url, install: false, onError: () => {} });
    const euEvents: RawDoc[] = [];
    const pubEvents: RawDoc[] = [];
    euFeed.onChanges((e) => euEvents.push(...e));
    pubFeed.onChanges((e) => pubEvents.push(...e));
    await Promise.all([euFeed.start(), pubFeed.start()]);
    try {
      expect(euFeed.schema).toBe(EU);
      expect(pubFeed.schema).toBe("public");
      await eu.commit([{ op: "set", path: "projects/eu1", data: { r: "eu" } } as any]);
      await pub.commit([{ op: "set", path: "users/na1", data: { r: "na" } } as any]);
      // One transaction writing both schemas: each feed must still see its row (separate "locked" settings).
      const c = await db.pool.connect();
      try {
        await c.query("begin");
        await c.query(
          `insert into ${EU}.docstore_docs (path, parent, coll_id, doc_id, data) values ('projects/both', 'projects', 'projects', 'both', '{}')`
        );
        await c.query(`insert into public.docstore_docs (path, parent, coll_id, doc_id, data) values ('users/both', 'users', 'users', 'both', '{}')`);
        await c.query("commit");
      } finally {
        c.release();
      }
      await waitFor(() => euEvents.some((e) => e.path === "projects/both") && pubEvents.some((e) => e.path === "users/both"), 4000, "both feeds");
      expect(euEvents.map((e) => e.path).sort()).toEqual(["projects/both", "projects/eu1"]);
      expect(pubEvents.map((e) => e.path).sort()).toEqual(["users/both", "users/na1"]);
      for (const evs of [euEvents, pubEvents]) for (let i = 1; i < evs.length; i++) expect(evs[i].version).toBeGreaterThan(evs[i - 1].version);
    } finally {
      await Promise.all([euFeed.stop(), pubFeed.stop()]);
    }
  });

  test("a writer in flight on one schema does not hold back the other schema's watermark", async () => {
    const euFeed = new ChangeFeed({ pool: db.pool, listen: db.url, schema: EU, install: false, onError: () => {} });
    const euEvents: RawDoc[] = [];
    euFeed.onChanges((e) => euEvents.push(...e));
    await euFeed.start();
    const slow = await db.pool.connect();
    try {
      await slow.query("begin");
      await slow.query(`insert into public.docstore_docs (path, parent, coll_id, doc_id, data) values ('users/slow', 'users', 'users', 'slow', '{}')`);
      await eu.commit([{ op: "set", path: "projects/fast", data: {} } as any]);
      await waitFor(() => euEvents.some((e) => e.path === "projects/fast"), 3000, "EU event while a public writer is open");
      await slow.query("rollback");
    } finally {
      slow.release();
      await euFeed.stop();
    }
  });
});

describe("hub, gateway store and admin onSnapshot on the EU schema", () => {
  test("query listener and gateway store read the EU schema", async () => {
    const engine = await loadCoreEngine();
    const feed = new ChangeFeed({ pool: db.pool, listen: db.url, schema: EU, install: false, onError: () => {} });
    await feed.start();
    const hub = new SubscriptionHub({ feed, engine, debounceMs: 10 });
    await eu.commit([{ op: "set", path: "agents/a", data: { n: 1 } } as any]);
    await pub.commit([{ op: "set", path: "agents/p", data: { n: 1 } } as any]);
    const snaps: string[][] = [];
    const docSnaps: any[] = [];
    const unsub = hub.listenQuery({ parent: "agents", where: [], orderBy: [] } as any, (e: any) =>
      snaps.push(e.docs.map((d: RawDoc) => d.path))
    );
    const unsubDoc = hub.listenDoc("agents/a", (e: any) => docSnaps.push(e.doc?.data ?? null));
    try {
      await waitFor(() => snaps.length > 0 && docSnaps.length > 0, 3000, "initial snapshots");
      expect(snaps[0]).toEqual(["agents/a"]);
      await eu.commit([{ op: "set", path: "agents/b", data: { n: 2 } } as any]);
      await eu.commit([{ op: "set", path: "agents/a", data: { n: 3 } } as any]);
      await waitFor(() => snaps.some((s) => s.includes("agents/b")) && docSnaps.length > 1, 3000, "live updates");
      expect(snaps[snaps.length - 1]).toEqual(["agents/a", "agents/b"]);

      const store = createPgGatewayStore({ pool: db.pool, engine, schema: EU, commitWrites: async () => ({ version: 0 }) });
      expect((await store.get("agents/b"))?.path).toBe("agents/b");
      expect(await store.get("agents/p")).toBeNull();
      const q = await store.query({ parent: "agents", where: [], orderBy: [] } as any);
      expect(q.docs.map((d) => d.path)).toEqual(["agents/a", "agents/b"]);
    } finally {
      unsub();
      unsubDoc();
      hub.close();
      await feed.stop();
    }
  });

  test("admin onSnapshot listens per database: eu-data on the EU schema, (default) on public", async () => {
    const savedUrl = process.env.DOCSTORE_DATABASE_URL;
    const savedLocal = process.env.DOCSTORE_LOCAL_DATABASES;
    process.env.DOCSTORE_DATABASE_URL = db.url;
    process.env.DOCSTORE_LOCAL_DATABASES = "(default),eu-data";
    configureDocstore({ pool: db.pool });
    try {
      const euSeen: any[] = [];
      const pubSeen: any[] = [];
      const u1 = getFirestore("eu-data")
        .doc("live/x")
        .onSnapshot((s: any) => euSeen.push(s.exists ? s.data() : null));
      const u2 = getFirestore()
        .doc("live/x")
        .onSnapshot((s: any) => pubSeen.push(s.exists ? s.data() : null));
      await waitFor(() => euSeen.length > 0 && pubSeen.length > 0, 4000, "initial onSnapshot");
      await getFirestore("eu-data").doc("live/x").set({ where: "eu" });
      await waitFor(() => euSeen.some((d) => d?.where === "eu"), 4000, "EU onSnapshot update");
      await sleep(300);
      expect(pubSeen.every((d) => d === null)).toBe(true);
      u1();
      u2();
    } finally {
      if (savedUrl === undefined) delete process.env.DOCSTORE_DATABASE_URL;
      else process.env.DOCSTORE_DATABASE_URL = savedUrl;
      if (savedLocal === undefined) delete process.env.DOCSTORE_LOCAL_DATABASES;
      else process.env.DOCSTORE_LOCAL_DATABASES = savedLocal;
      await closeDocstore();
    }
  });

  test("NA default (no DOCSTORE_LOCAL_DATABASES): eu-data listeners stay on the (default) hub, as before", async () => {
    const savedUrl = process.env.DOCSTORE_DATABASE_URL;
    const savedLocal = process.env.DOCSTORE_LOCAL_DATABASES;
    process.env.DOCSTORE_DATABASE_URL = db.url;
    delete process.env.DOCSTORE_LOCAL_DATABASES;
    configureDocstore({ pool: db.pool });
    try {
      await getFirestore("eu-data").doc("legacy/a").set({ where: "eu" });
      await getFirestore().doc("legacy/a").set({ where: "public" });
      const seen: any[] = [];
      const u = getFirestore("eu-data")
        .doc("legacy/a")
        .onSnapshot(
          (s: any) => seen.push(s.exists ? s.data() : null),
          (e: any) => seen.push({ error: String(e) })
        );
      await waitFor(() => seen.length > 0, 4000, "initial onSnapshot");
      // Today's NA behaviour, kept: the listener reads the public schema, not docstore_eu_data.
      expect(seen[0]).toEqual({ where: "public" });
      u();
    } finally {
      if (savedUrl === undefined) delete process.env.DOCSTORE_DATABASE_URL;
      else process.env.DOCSTORE_DATABASE_URL = savedUrl;
      if (savedLocal !== undefined) process.env.DOCSTORE_LOCAL_DATABASES = savedLocal;
      await closeDocstore();
    }
  });

  test("admin onSnapshot on a database that is not local fails (callers fall back to reads)", async () => {
    const saved = { l: process.env.DOCSTORE_LOCAL_DATABASES, u: process.env.DOCSTORE_REMOTE_DEFAULT_URL };
    process.env.DOCSTORE_LOCAL_DATABASES = "eu-data";
    process.env.DOCSTORE_REMOTE_DEFAULT_URL = "http://127.0.0.1:9";
    configureDocstore({ pool: db.pool });
    try {
      const err = await new Promise<any>((resolve) => {
        getFirestore()
          .doc("live/y")
          .onSnapshot(
            () => resolve(null),
            (e: any) => resolve(e)
          );
      });
      expect(String(err?.message)).toContain("not local");
    } finally {
      for (const [k, v] of [
        ["DOCSTORE_LOCAL_DATABASES", saved.l],
        ["DOCSTORE_REMOTE_DEFAULT_URL", saved.u],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await closeDocstore();
    }
  });

  test("a gateway bound to eu-data refuses a hello for another database", async () => {
    const engine = await loadCoreEngine();
    const feed = new ChangeFeed({ pool: db.pool, listen: db.url, schema: EU, install: false, onError: () => {} });
    await feed.start();
    const hub = new SubscriptionHub({ feed, engine });
    const gw = await startStandaloneGateway({
      hub,
      databaseId: "eu-data",
      store: createPgGatewayStore({ pool: db.pool, engine, schema: EU, commitWrites: async () => ({ version: 0 }) }),
      authenticate: async () => ({ uid: "u", claims: {} }),
      policy: { check: async () => true },
      onError: () => {},
    });
    const open = async (dbId: string) => {
      const ws = new WebSocket(gw.url);
      const msgs: any[] = [];
      let closed: number | null = null;
      ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
      ws.on("close", (code) => (closed = code));
      ws.on("error", () => {});
      await new Promise<void>((r) => ws.once("open", () => r()));
      ws.send(JSON.stringify({ t: "hello", token: "t", db: dbId }));
      return { ws, msgs, closed: () => closed };
    };
    try {
      const bad = await open("(default)");
      await waitFor(() => bad.closed() !== null, 3000, "close");
      expect(bad.closed()).toBe(4400);
      expect(bad.msgs[0]).toMatchObject({ t: "error", code: "failed-precondition" });
      const good = await open("eu-data");
      await waitFor(() => good.msgs.some((m) => m.t === "ready"), 3000, "ready");
      good.ws.send(JSON.stringify({ t: "get", id: 1, path: "agents/b" }));
      await waitFor(() => good.msgs.some((m) => m.id === 1), 3000, "get reply");
      expect(good.msgs.find((m) => m.id === 1)?.doc?.path).toBe("agents/b");
      good.ws.close();
    } finally {
      await gw.close();
      hub.close();
      await feed.stop();
    }
  });
});
