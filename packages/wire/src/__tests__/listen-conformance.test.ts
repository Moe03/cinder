// Listen stream behaviour the Firebase JS SDK's integration suite relies on (packages/conformance/firestore-web), at
// the protocol level: targets resuming from a read time (bundles, "load with documents already pulled from backend")
// and Listen on a named database ("can keep docs separate with multi-db when online").
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { createTestDb, pgGate, type TestDb } from "@cinderdb/core/testing";
import { ensureSchema, schemaForDatabaseId } from "@cinderdb/core";
import { ChangeFeed, SubscriptionHub, installChangeFeed, loadCoreEngine } from "@cinderdb/realtime";
import { createWireServer, type WireServer } from "../index";
import { listenStream } from "../listen";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });

const ADMIN = "listen-conformance-admin-" + "x".repeat(32);
const P = "projects/demo-wire/databases";

let db: TestDb;
let wire: WireServer;
const live: { feed: ChangeFeed; hub: SubscriptionHub }[] = [];

beforeAll(async () => {
  db = await createTestDb();
  const engine = await loadCoreEngine();
  const databases = { "(default)": schemaForDatabaseId("(default)"), db1: schemaForDatabaseId("db1") };
  const hubs: Record<string, SubscriptionHub> = {};
  for (const [id, schema] of Object.entries(databases)) {
    await ensureSchema(db.pool, { schema });
    await installChangeFeed(db.pool, schema);
    const feed = new ChangeFeed({ pool: db.pool, schema, listen: db.url, install: false, pollIntervalMs: 100, onError: () => {} });
    await feed.start();
    const hub = new SubscriptionHub({ feed, engine, debounceMs: 5, onError: () => {} } as any);
    live.push({ feed, hub });
    hubs[id] = hub;
  }
  wire = createWireServer({
    pool: db.pool,
    databases,
    policy: { check: async () => true },
    authenticate: async () => null,
    adminTokens: [ADMIN],
    realtime: { hub: hubs["(default)"], hubs: { db1: hubs.db1 } },
    onError: (e) => console.error("[listen-conformance]", e),
  });
}, 30_000);

afterAll(async () => {
  await wire?.close();
  for (const x of live) {
    x.hub.close();
    await x.feed.stop().catch(() => {});
  }
  await db?.drop();
});

/** Runs a Listen stream with the given requests and collects responses until `until` holds (or 5 s pass). */
async function listen(reqs: any[], until: (out: any[]) => boolean): Promise<any[]> {
  const svc = wire.firestore;
  const caller = await svc.caller({ headers: { authorization: `Bearer ${ADMIN}` }, transport: "grpc" });
  const out: any[] = [];
  const ac = new AbortController();
  let wake: () => void = () => {};
  const done = new Promise<void>((r) => (wake = r));
  const input = (async function* () {
    for (const r of reqs) yield r;
    await done;
  })();
  const run = listenStream(svc, caller, input, (r) => {
    out.push(r);
    if (until(out)) wake();
  }, ac.signal).then(
    () => wake(),
    (e) => {
      out.push({ error: String(e) });
      wake();
    }
  );
  await Promise.race([done, Bun.sleep(5000)]);
  ac.abort();
  wake();
  await run;
  return out;
}

const isCurrent = (out: any[]) => out.some((r) => r.targetChange?.targetChangeType === "CURRENT");
const kinds = (out: any[]) => out.map((r) => (r.targetChange ? r.targetChange.targetChangeType + (r.targetChange.targetIds?.length ? "" : "*") : Object.keys(r)[0]));

async function write(database: string, path: string, data: Record<string, unknown>) {
  const svc = wire.firestore;
  const caller = await svc.caller({ headers: { authorization: `Bearer ${ADMIN}` }, transport: "grpc" });
  await svc.commit(caller, {
    database: `${P}/${database}`,
    writes: [{ update: { name: `${P}/${database}/documents/${path}`, fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, { stringValue: String(v) }])) } }],
  });
}

describe("Listen: read-time targets and named databases", () => {
  test("a query target with a readTime gets a RESET and the full current result", async () => {
    await write("(default)", "rt/a", { k: "a" });
    await write("(default)", "rt/b", { k: "b" });
    const out = await listen(
      [{ database: `${P}/(default)`, addTarget: { targetId: 2, readTime: "2020-01-01T00:00:00Z", query: { parent: `${P}/(default)/documents`, structuredQuery: { from: [{ collectionId: "rt" }] } } } }],
      isCurrent
    );
    expect(kinds(out)).toEqual(["ADD", "RESET", "documentChange", "documentChange", "CURRENT", "NO_CHANGE*"]);
  });

  test("a document target with a readTime reports the documents that exist and the ones that do not", async () => {
    const out = await listen(
      [{ database: `${P}/(default)`, addTarget: { targetId: 4, readTime: "2020-01-01T00:00:00Z", documents: { documents: [`${P}/(default)/documents/rt/a`, `${P}/(default)/documents/rt/missing`] } } }],
      isCurrent
    );
    expect(kinds(out)).toEqual(["ADD", "documentChange", "documentDelete", "CURRENT", "NO_CHANGE*"]);
  });

  test("Listen serves a named database from its own change feed, and keeps its documents apart", async () => {
    await write("db1", "users/doc1", { name: "in db1" });
    const q = (database: string) => [{ database: `${P}/${database}`, addTarget: { targetId: 1, documents: { documents: [`${P}/${database}/documents/users/doc1`] } } }];
    const one = await listen(q("db1"), isCurrent);
    expect(kinds(one)).toEqual(["ADD", "documentChange", "CURRENT", "NO_CHANGE*"]);
    expect(one[1].documentChange.document.fields.name.stringValue).toBe("in db1");
    const other = await listen(q("(default)"), isCurrent);
    expect(kinds(other)).toEqual(["ADD", "CURRENT", "NO_CHANGE*"]);
    // A change in db1 arrives on a live db1 listener.
    const live = listen(q("db1"), (out) => out.filter((r) => r.documentChange).length >= 2);
    await Bun.sleep(300);
    await write("db1", "users/doc1", { name: "changed" });
    const changed = (await live).filter((r) => r.documentChange);
    expect(changed.at(-1).documentChange.document.fields.name.stringValue).toBe("changed");
  });

  test("a query the engine refuses fails its target with the cause, and the stream goes on", async () => {
    const parent = `${P}/(default)/documents`;
    const bad = { from: [{ collectionId: "rt" }], where: { fieldFilter: { field: { fieldPath: "k" }, op: "NOT_EQUAL", value: { stringValue: "z" } } }, orderBy: [{ field: { fieldPath: "__name__" }, direction: "ASCENDING" }, { field: { fieldPath: "k" }, direction: "ASCENDING" }] };
    const out = await listen(
      [
        { database: `${P}/(default)`, addTarget: { targetId: 6, query: { parent, structuredQuery: bad } } },
        { database: `${P}/(default)`, addTarget: { targetId: 8, query: { parent, structuredQuery: { from: [{ collectionId: "rt" }] } } } },
      ],
      isCurrent
    );
    const removed = out.find((r) => r.targetChange?.targetChangeType === "REMOVE");
    expect(removed.targetChange.targetIds).toEqual([6]);
    expect(removed.targetChange.cause.code).toBe(3);
    expect(removed.targetChange.cause.message).toMatch(/order by clause cannot contain more fields after the key/);
    expect(out.some((r) => r.error)).toBe(false);
    expect(out.find((r) => r.targetChange?.targetChangeType === "CURRENT").targetChange.targetIds).toEqual([8]);
  });

  test("a database without a hub is refused with FAILED_PRECONDITION", async () => {
    const out = await listen([{ database: `${P}/nope`, addTarget: { targetId: 1, documents: { documents: [`${P}/nope/documents/a/b`] } } }], (o) => o.length > 0);
    expect(String(out[0]?.error)).toMatch(/does not exist|not served/);
  });
});
