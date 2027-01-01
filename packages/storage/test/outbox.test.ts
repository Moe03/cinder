// Storage events through the real cinder_events outbox: createStorage with outboxEventSink on a throwaway local
// Postgres (cinder_wp4_<random>, dropped afterwards), delivered by the EventRunner the functions host runs its
// storage triggers on. Skipped when no local Postgres is running. Synthetic data only.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import pg from "pg";
import { pgGate, TEST_PG_URL } from "@cinderdb/core/testing";
import { EventRunner, onCinderEvent, type CinderEvent } from "@cinderdb/triggers/event-runner";
import { EVENT_KINDS, installEventsSchema, type StorageObjectEventData } from "@cinderdb/triggers/events";
import { MemoryAdapter } from "../src/adapters/memory";
import { createStorage } from "../src/admin";
import { outboxEventSink } from "../src/outbox";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

const BUCKET = "app.appspot.com";
let name = "";
let pool: pg.Pool;
let runner: EventRunner | null = null;
const seen: CinderEvent[] = [];

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: TEST_PG_URL, connectionTimeoutMillis: 5000 });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  const host = new URL(TEST_PG_URL).hostname;
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) throw new Error(`refusing non-local Postgres ${host}`);
  name = `cinder_wp4_${Math.random().toString(36).slice(2, 10)}`;
  await admin((c) => c.query(`create database ${name}`));
  const u = new URL(TEST_PG_URL);
  u.pathname = `/${name}`;
  pool = new pg.Pool({ connectionString: u.toString(), max: 8 });
  pool.on("error", () => {});
  await installEventsSchema(pool);
  // The same bucket filter the functions host's storage triggers apply.
  const on = (kind: string) =>
    onCinderEvent({ name: `wp4-${kind}`, kinds: kind, filter: (e) => (e.data as StorageObjectEventData).bucket === BUCKET }, (e) => void seen.push(e));
  runner = new EventRunner({
    pool,
    listen: u.toString(),
    definitions: [on(EVENT_KINDS.storageObjectFinalized), on(EVENT_KINDS.storageObjectDeleted), on(EVENT_KINDS.storageObjectMetadataUpdated)],
    pollIntervalMs: 100,
    log: () => {},
  });
  await runner.start();
});

afterAll(async () => {
  await runner?.stop();
  await pool?.end().catch(() => {});
  if (/^cinder_wp4_[a-z0-9]+$/.test(name)) await admin((c) => c.query(`drop database if exists ${name} with (force)`));
});

async function waitFor(pred: () => boolean, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > until) throw new Error("timed out");
    await Bun.sleep(25);
  }
}

describe("storage events in the cinder_events outbox", () => {
  test("finalize, metadata update and delete each write exactly one row, delivered to the storage triggers", async () => {
    const storage = createStorage({ adapter: new MemoryAdapter(), defaultBucket: BUCKET, onEvent: outboxEventSink(pool) });
    const f = storage.bucket().file("reports/q4.pdf");
    await f.save("pdf bytes", { contentType: "application/pdf", metadata: { metadata: { owner: "ana" } } });
    await f.setMetadata({ cacheControl: "no-cache" });
    await f.delete();
    // A failed precondition writes nothing and publishes nothing.
    await f.save("x");
    await f.save("y", { preconditionOpts: { ifGenerationMatch: 0 } }).catch(() => undefined);

    const rows = (await pool.query(`select kind, subject, data from cinder_events order by id`)).rows;
    expect(rows.map((r) => `${r.kind} ${r.subject}`)).toEqual([
      `storage.object.finalized ${BUCKET}/reports/q4.pdf`,
      `storage.object.metadataUpdated ${BUCKET}/reports/q4.pdf`,
      `storage.object.deleted ${BUCKET}/reports/q4.pdf`,
      `storage.object.finalized ${BUCKET}/reports/q4.pdf`,
    ]);
    expect(rows[0].data).toMatchObject({ bucket: BUCKET, name: "reports/q4.pdf", size: "9", contentType: "application/pdf", metageneration: "1", metadata: { owner: "ana" } });
    expect(rows[0].data.crc32c).toMatch(/^[A-Za-z0-9+/]{6}==$/);
    expect(rows[1].data).toMatchObject({ metageneration: "2", cacheControl: "no-cache" });
    expect(rows[2].data.timeDeleted).toBeDefined();

    await waitFor(() => seen.length === 4);
    // One handler per kind, each with its own cursor: in id order per kind, not across kinds.
    seen.sort((a, b) => Number(BigInt(a.id) - BigInt(b.id)));
    expect(seen.map((e) => e.kind)).toEqual(rows.map((r) => r.kind));
    const first = seen[0].data as StorageObjectEventData;
    expect(seen[0].subject).toBe(`${BUCKET}/reports/q4.pdf`);
    expect(first.name).toBe("reports/q4.pdf");
    expect(first.id).toBe(`${BUCKET}/reports/q4.pdf/${first.generation}`);
  });

  test("a sink on a database without the outbox is a no-op, and the write still succeeds", async () => {
    const empty = `cinder_wp4_${Math.random().toString(36).slice(2, 10)}`;
    await admin((c) => c.query(`create database ${empty}`));
    const u = new URL(TEST_PG_URL);
    u.pathname = `/${empty}`;
    const p2 = new pg.Pool({ connectionString: u.toString(), max: 2 });
    try {
      const storage = createStorage({ adapter: new MemoryAdapter(), defaultBucket: BUCKET, onEvent: outboxEventSink(p2) });
      await storage.bucket().file("a.txt").save("a");
      expect((await storage.bucket().file("a.txt").exists())[0]).toBe(true);
    } finally {
      await p2.end();
      await admin((c) => c.query(`drop database if exists ${empty} with (force)`));
    }
  });
});
