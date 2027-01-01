// The cinder_events outbox and EventRunner against a throwaway local Postgres. Synthetic data only.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { spawn } from "node:child_process";
import path from "node:path";
import pg from "pg";
import { pgGate } from "@cinderdb/core/testing";
import { createTriggerTestDb, sleep, waitFor, type TriggerTestDb } from "./pg";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

type Ev = typeof import("../events");
type Run = typeof import("../event-runner");
let E: Ev;
let R: Run;
let db: TriggerTestDb;
const runners: import("../event-runner").EventRunner[] = [];
const quiet = () => {};

async function startRunner(defs: import("../event-runner").EventTriggerDefinition[], extra: Partial<import("../event-runner").EventRunnerOptions> = {}) {
  const r = new R.EventRunner({ pool: db.pool, listen: db.url, definitions: defs, pollIntervalMs: 100, log: quiet, ...extra });
  runners.push(r);
  await r.start();
  return r;
}

beforeAll(async () => {
  E = await import("../events");
  R = await import("../event-runner");
  db = await createTriggerTestDb();
  await db.pool.query(`create table delivered (who text, id bigint, subject text, at timestamptz default now())`);
});

afterAll(async () => {
  await Promise.allSettled(runners.splice(0).map((r) => r.stop()));
  await db?.drop();
});

describe("publishEvent", () => {
  test("is a no-op before the outbox exists, and for kinds nobody consumes", async () => {
    expect(await E.publishEvent(db.pool, "auth.user.created", "u0", { uid: "u0" })).toBeNull();
    await E.installEventsSchema(db.pool);
    await E.installEventsSchema(db.pool); // idempotent
    expect(await E.publishEvent(db.pool, "auth.user.created", "u0", { uid: "u0" })).toBeNull();
    expect((await db.pool.query(`select count(*)::int as n from cinder_events`)).rows[0].n).toBe(0);
  });

  test("rejects malformed kinds and subjects", async () => {
    await expect(E.publishEvent(db.pool, "Auth User", "u", {})).rejects.toThrow(/bad event kind/);
    await expect(E.publishEvent(db.pool, "auth.user.created", "", {})).rejects.toThrow(/subject/);
  });

  test("the table has the contract's columns", async () => {
    const cols = (await db.pool.query(`select column_name, data_type from information_schema.columns where table_name = 'cinder_events' order by ordinal_position`)).rows;
    expect(cols.map((c) => `${c.column_name}:${c.data_type}`)).toEqual(["id:bigint", "kind:text", "subject:text", "data:jsonb", "created_at:timestamp with time zone"]);
  });
});

describe("EventRunner", () => {
  test("delivers each event once, in order, with its payload; a rolled back write publishes nothing", async () => {
    const seen: Array<{ kind: string; subject: string; data: any; attempt: number; id: string }> = [];
    const r = await startRunner([R.onCinderEvent({ kinds: ["auth.user.created", "auth.user.deleted"], name: "users" }, (e) => void seen.push(e))]);
    expect(r.handlerNames).toEqual(["users"]);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await E.publishEvent(db.pool, "auth.user.created", `u${i}`, { uid: `u${i}`, n: i }))!);
    // published inside a transaction that rolls back: never delivered
    const c = await db.pool.connect();
    await c.query("begin");
    expect(await E.publishEvent(c, "auth.user.created", "ghost", { uid: "ghost" })).not.toBeNull();
    await c.query("rollback");
    c.release();
    ids.push((await E.publishEvent(db.pool, "auth.user.deleted", "u1", { uid: "u1" }))!);
    await E.publishEvent(db.pool, "storage.object.finalized", "b/x", { bucket: "b", name: "x" }); // not consumed: not stored
    await r.drain();
    expect(seen.map((s) => `${s.kind}:${s.subject}`)).toEqual([
      "auth.user.created:u0",
      "auth.user.created:u1",
      "auth.user.created:u2",
      "auth.user.created:u3",
      "auth.user.created:u4",
      "auth.user.deleted:u1",
    ]);
    expect(seen.map((s) => s.id)).toEqual(ids);
    expect(seen[2]!.data).toEqual({ uid: "u2", n: 2 });
    expect(seen.every((s) => s.attempt === 1)).toBe(true);
    expect((await db.pool.query(`select count(*)::int as n from cinder_events where kind = 'storage.object.finalized'`)).rows[0].n).toBe(0);
    await r.stop();
  });

  test("a lower id that commits after a higher one is still delivered", async () => {
    const seen: string[] = [];
    const r = await startRunner([R.onCinderEvent({ kinds: "gap.test.event", name: "gap" }, (e) => void seen.push(e.subject))]);
    const slow = await db.pool.connect();
    await slow.query("begin");
    await E.publishEvent(slow, "gap.test.event", "first", {}); // takes the lower id, commits last
    await E.publishEvent(db.pool, "gap.test.event", "second", {});
    await sleep(400); // several polls while "first" is in flight
    expect(seen).toEqual([]); // the watermark holds "second" back until "first" is decided
    await slow.query("commit");
    slow.release();
    await waitFor(() => seen.length === 2, 5000, "both events");
    expect(seen).toEqual(["first", "second"]);
    await r.stop();
  });

  test("filter skips events; failures retry with backoff, then dead-letter, and the handler moves on", async () => {
    const tries: Record<string, number> = {};
    const ok: string[] = [];
    const r = await startRunner(
      [
        R.onCinderEvent(
          { kinds: "retry.test.event", name: "flaky", maxAttempts: 3, filter: (e) => e.subject !== "skip" },
          (e) => {
            tries[e.subject] = (tries[e.subject] ?? 0) + 1;
            if (e.subject === "bad") throw new Error("always fails");
            if (e.subject === "once" && e.attempt === 1) throw new Error("fails once");
            ok.push(`${e.subject}#${e.attempt}`);
          }
        ),
      ],
      { backoffBaseMs: 20, backoffMaxMs: 50 }
    );
    for (const s of ["skip", "once", "bad", "after"]) await E.publishEvent(db.pool, "retry.test.event", s, {});
    await waitFor(() => ok.includes("after#1"), 8000, "the event after the dead letter");
    expect(tries).toEqual({ once: 2, bad: 3, after: 1 });
    expect(ok).toEqual(["once#2", "after#1"]);
    const dl = (await db.pool.query(`select handler, subject, attempts, error from cinder_event_dead_letters where handler = 'flaky'`)).rows;
    expect(dl.length).toBe(1);
    expect(dl[0]).toMatchObject({ handler: "flaky", subject: "bad", attempts: 3 });
    expect(dl[0].error).toContain("always fails");
    expect(r.stats).toMatchObject({ deadLettered: 1, skipped: 1 });
    await r.stop();
  });

  test("a replay requested in the table (the console's action) re-delivers the dead letter on the next poll", async () => {
    let fixed = false;
    const ok: string[] = [];
    const r = await startRunner(
      [
        R.onCinderEvent({ kinds: "replay.test.event", name: "replayer", maxAttempts: 2 }, (e) => {
          if (!fixed) throw new Error("smtp down");
          ok.push(`${e.subject}#${e.attempt}`);
        }),
      ],
      { backoffBaseMs: 20, backoffMaxMs: 50 }
    );
    await E.publishEvent(db.pool, "replay.test.event", "u1", { uid: "u1" });
    await waitFor(async () => (await db.pool.query(`select 1 from cinder_event_dead_letters where handler = 'replayer'`)).rowCount === 1, 8000, "dead letter");
    const row = async () => (await db.pool.query(`select replayed_at, replay_requested_at, replay_error from cinder_event_dead_letters where handler = 'replayer'`)).rows[0];
    await db.pool.query(`update cinder_event_dead_letters set replay_requested_at = now(), replay_requested_by = 'test' where handler = 'replayer'`);
    await waitFor(async () => (await row()).replay_error !== null, 5000, "failed replay recorded");
    expect((await row()).replay_error).toContain("smtp down");
    expect((await row()).replay_requested_at).toBeNull();
    fixed = true;
    await db.pool.query(`update cinder_event_dead_letters set replay_requested_at = now() where handler = 'replayer'`);
    await waitFor(async () => (await row()).replayed_at !== null, 5000, "successful replay recorded");
    expect((await row()).replay_error).toBeNull();
    expect(ok).toEqual(["u1#1"]);
    await r.stop();
  });

  test("a new handler does not see events published before its first start", async () => {
    await startRunner([R.onCinderEvent({ kinds: "late.test.event", name: "late-a" }, () => {})]);
    await E.publishEvent(db.pool, "late.test.event", "old", {});
    const seen: string[] = [];
    const r = await startRunner([R.onCinderEvent({ kinds: "late.test.event", name: "late-b" }, (e) => void seen.push(e.subject))]);
    await E.publishEvent(db.pool, "late.test.event", "new", {});
    await r.drain();
    expect(seen).toEqual(["new"]);
  });

  test("two runners share a handler through the lease: each event is delivered once", async () => {
    const seen: string[] = [];
    const def = () => R.onCinderEvent({ kinds: "lease.test.event", name: "leased" }, (e) => void seen.push(e.subject));
    const a = await startRunner([def()]);
    const b = await startRunner([def()]);
    for (let i = 0; i < 20; i++) await E.publishEvent(db.pool, "lease.test.event", `e${i}`, {});
    await a.drain();
    await b.drain();
    expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => `e${i}`));
  });

  test("kill -9 mid-batch and restart: every event at least once, no event twice after its handler succeeded", async () => {
    await E.installEventsSchema(db.pool);
    const child = (crashOn: string) =>
      new Promise<number | null>((resolve, reject) => {
        const p = spawn(process.execPath, [path.join(import.meta.dir, "event-crash-child.ts")], {
          env: { ...process.env, TEST_DB_URL: db.url, CRASH_ON: crashOn },
          stdio: ["ignore", "pipe", "inherit"],
        });
        (p as any).on("error", reject);
        (p as any).on("exit", (code: number | null, sig: string | null) => resolve(sig ? -1 : code));
        p.stdout.on("data", (b: Buffer) => {
          if (b.toString().includes("idle")) p.kill("SIGTERM");
        });
      });
    // First run registers the handler (its cursor starts at the head), then the events are published.
    const first = spawn(process.execPath, [path.join(import.meta.dir, "event-crash-child.ts")], {
      env: { ...process.env, TEST_DB_URL: db.url, CRASH_ON: "none", REGISTER_ONLY: "1" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    await new Promise((r) => (first as any).on("exit", r));
    for (let i = 0; i < 12; i++) await E.publishEvent(db.pool, "crash.test.event", `c${i}`, {});
    expect(await child("c7")).toBe(-1); // killed while handling c7
    const before = (await db.pool.query(`select subject from delivered where who = 'crash' order by id`)).rows.map((r) => r.subject);
    expect(before).toEqual(["c0", "c1", "c2", "c3", "c4", "c5", "c6"]);
    expect(await child("none")).toBe(0); // restart runs to the end
    const all = (await db.pool.query(`select subject, count(*)::int as n from delivered where who = 'crash' group by subject order by min(id)`)).rows;
    expect(all.map((r) => r.subject)).toEqual(Array.from({ length: 12 }, (_, i) => `c${i}`));
    expect(all.every((r) => r.n === 1)).toBe(true);
  }, 30_000);
});

describe("blocking hook client", () => {
  test("posts the request with the secret and maps results and errors", async () => {
    const calls: any[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as any;
        calls.push({ path: new URL(req.url).pathname, auth: req.headers.get("authorization"), body });
        if (body.data.user.uid === "blocked") return Response.json({ error: { status: "PERMISSION_DENIED", message: "nope", details: { why: 1 } } }, { status: 403 });
        if (new URL(req.url).pathname.endsWith("beforeSignIn")) return Response.json({ error: { status: "NOT_FOUND", message: "none" } }, { status: 404 });
        return Response.json({ result: { displayName: "Set by hook" } });
      },
    });
    try {
      const hooks = E.createBlockingHookClient({ url: `http://localhost:${server.port}/`, secret: "s".repeat(20) });
      const req = { user: { uid: "u1", email: "a@example.test" }, providerId: "password" };
      expect(await hooks.beforeCreate(req)).toEqual({ displayName: "Set by hook" });
      expect(calls[0]).toMatchObject({ path: "/__cinder/blocking/beforeCreate", auth: `Bearer ${"s".repeat(20)}`, body: { data: req } });
      expect(await hooks.beforeSignIn(req)).toBeNull(); // no hook defined for the event
      const err = await hooks.beforeCreate({ ...req, user: { uid: "blocked" } }).catch((e) => e);
      expect(err).toBeInstanceOf(E.BlockingHookError);
      expect(err).toMatchObject({ code: "permission-denied", status: "PERMISSION_DENIED", message: "nope", details: { why: 1 } });
    } finally {
      server.stop(true);
    }
    const down = E.createBlockingHookClient({ url: "http://127.0.0.1:9", secret: "s".repeat(20), timeoutMs: 2000 });
    const err = await down.beforeCreate({ user: { uid: "u" }, providerId: "password" }).catch((e) => e);
    expect(err).toBeInstanceOf(E.BlockingHookError);
    expect(["unavailable", "deadline-exceeded"]).toContain(err.code);
  });
});
