// FunctionsHost embedded in a process: schedules in both shapes, in-process blocking hooks, v1 storage/auth
// payload shapes, and the onRequest timeout. Throwaway local Postgres, synthetic data only.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import { createTestDb, waitFor, type TestDb } from "./pg";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });

let db: TestDb;
let host: import("../host").FunctionsHost;
let E: typeof import("@cinderdb/triggers/events");
const seen: Record<string, any[]> = { v1: [], v2: [], user: [], object: [], signIn: [] };

beforeAll(async () => {
  db = await createTestDb();
  E = await import("@cinderdb/triggers/events");
  const A = await import("@cinderdb/admin");
  await A.createFirestore({ pool: db.pool }).ensureSchema();
  const v1 = await import("../v1/index");
  const v2 = await import("../v2/index");
  const { FunctionsHost } = await import("../host");
  host = new FunctionsHost({
    module: {
      v1sched: v1.pubsub.schedule("every 5 minutes").timeZone("Africa/Cairo").onRun((ctx) => void seen.v1.push(ctx)),
      v2sched: v2.scheduler.onSchedule({ schedule: "0 9 * * *", timeZone: "Africa/Cairo" }, (ev) => void seen.v2.push(ev)),
      userCreated: v1.auth.user().onCreate((user, ctx) => void seen.user.push({ user, ctx })),
      objects: v1.storage.object().onMetadataUpdate((object, ctx) => void seen.object.push({ object, ctx })),
      signIn: v1.auth.user().beforeSignIn((user, ctx) => {
        seen.signIn.push({ user, ctx });
        if (user.disabled) throw new v1.https.HttpsError("permission-denied", "disabled");
        return { sessionClaims: { tier: "gold" } };
      }),
      slow: v1.runWith({ timeoutSeconds: 1 }).https.onRequest(async () => {
        await new Promise((r) => setTimeout(r, 1500));
      }),
    },
    pool: db.pool,
    listen: db.url,
    port: 0,
    hostname: "127.0.0.1",
    projectId: "demo-inproc",
    enableSchedules: false,
    eventOptions: { pollIntervalMs: 100 },
    triggerOptions: { pollIntervalMs: 100 },
    log: () => {},
  });
  await host.start();
}, 30_000);

afterAll(async () => {
  await host?.stop();
  const A = await import("@cinderdb/admin");
  await A.closeDocstore().catch(() => {});
  await db?.drop();
});

describe("embedded host", () => {
  test("v1 pubsub.schedule and v2 onSchedule run with their shapes, once per slot", async () => {
    const slot = new Date("2026-12-26T07:00:00.000Z");
    expect(await host.triggers!.fireSchedule("v1sched", slot)).toBe("ran");
    expect(await host.triggers!.fireSchedule("v1sched", slot)).toBe("skipped");
    expect(await host.triggers!.fireSchedule("v2sched", slot)).toBe("ran");
    expect(seen.v1[0]).toEqual({
      eventId: "v1sched-2026-12-26T07:00:00.000Z",
      timestamp: "2026-12-26T07:00:00.000Z",
      eventType: "google.pubsub.topic.publish",
      resource: { service: "pubsub.googleapis.com", name: "projects/demo-inproc/topics/firebase-schedule-v1sched" },
      params: {},
    });
    expect(seen.v2[0]).toEqual({ jobName: "v2sched", scheduleTime: "2026-12-26T07:00:00.000Z" });
  });

  test("auth.user().onCreate gets a UserRecord with toJSON; storage onMetadataUpdate gets ObjectMetadata", async () => {
    const data = { uid: "u9", email: "u9@example.test", emailVerified: true, disabled: false, metadata: { creationTime: "Sat, 26 Dec 2026 07:00:00 GMT", lastSignInTime: null }, providerData: [{ uid: "u9@example.test", providerId: "password", email: "u9@example.test" }] };
    await E.publishEvent(db.pool, "auth.user.created", "u9", data);
    await E.publishEvent(db.pool, "storage.object.metadataUpdated", "b/x.txt", { bucket: "b", name: "x.txt", metageneration: "2", metadata: { k: "v" } });
    await waitFor(() => seen.user.length === 1 && seen.object.length === 1, 8000, "events");
    const { user, ctx } = seen.user[0];
    expect(user.uid).toBe("u9");
    expect(user.emailVerified).toBe(true);
    expect(user.providerData[0].providerId).toBe("password");
    expect(user.toJSON()).toMatchObject({ uid: "u9", email: "u9@example.test", metadata: { creationTime: "Sat, 26 Dec 2026 07:00:00 GMT" } });
    expect(ctx.eventType).toBe("providers/firebase.auth/eventTypes/user.create");
    expect(ctx.resource).toEqual({ service: "firebaseauth.googleapis.com", name: "projects/demo-inproc" });
    expect(seen.object[0].object).toMatchObject({ kind: "storage#object", bucket: "b", name: "x.txt", metadata: { k: "v" } });
    expect(seen.object[0].ctx.eventType).toBe("google.storage.object.metadataUpdate");
  });

  test("host.blockingHooks runs beforeSignIn in process", async () => {
    const r = await host.blockingHooks.beforeSignIn({ user: { uid: "s1", email: "s1@example.test" }, providerId: "google.com", userAgent: "ua", locale: "en" });
    expect(r).toEqual({ sessionClaims: { tier: "gold" } });
    expect(seen.signIn[0].ctx).toMatchObject({ eventType: "providers/cloud.auth/eventTypes/user.beforeSignIn:google.com", userAgent: "ua", locale: "en", authType: "USER" });
    const err: any = await host.blockingHooks.beforeSignIn({ user: { uid: "s2", disabled: true }, providerId: "password" }).catch((e) => e);
    expect(err.code).toBe("permission-denied");
    expect(await host.blockingHooks.beforeCreate({ user: { uid: "s3" }, providerId: "password" })).toBeNull();
  });

  test("an onRequest that runs past timeoutSeconds gets 408", async () => {
    const r = await fetch(`${host.url}/slow`);
    expect(r.status).toBe(408);
  });
});

describe("background trigger switch (the emulator hub's disable/enableBackgroundTriggers)", () => {
  test("events published while disabled are consumed without running; enabled again, new events run", async () => {
    const before = seen.user.length;
    expect(host.backgroundTriggersEnabled).toBe(true);
    await host.setBackgroundTriggersEnabled(false);
    expect(host.backgroundTriggersEnabled).toBe(false);
    await E.publishEvent(db.pool, "auth.user.created", "off1", { uid: "off1", metadata: {}, providerData: [] });
    // Let the runner pass over it while delivery is off.
    await new Promise((r) => setTimeout(r, 600));
    await host.setBackgroundTriggersEnabled(true);
    await E.publishEvent(db.pool, "auth.user.created", "on1", { uid: "on1", metadata: {}, providerData: [] });
    await waitFor(() => seen.user.some((s) => s.user.uid === "on1"), 8000, "the event after enabling");
    expect(seen.user.slice(before).map((s) => s.user.uid)).toEqual(["on1"]);
  });
});
