// The "existing Firebase app": a small shop API written against firebase-admin, nothing else.
// It is started with `bun --preload @cinderdb/switch/bun-preload`, so every firebase-admin import goes through the
// switch, and the migration is driven from outside by the switch config file and the kill switch file.
//
// Like most firebase-admin apps it keeps one Firestore instance from startup (`firestore` below). The switch routes
// every call by the mode the database is in at that moment, so the same instance and its references move to
// Postgres at the write cutover and back at the rollback. Everything else is plain firebase-admin.
//
// The /admin/* routes are the operator's side of the app (freeze for the cutover, switch stats); they are the only
// place that imports @cinderdb/switch/control.

import { initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import * as control from "@cinderdb/switch/control";

initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const firestore = getFirestore();
const db = () => firestore;

// ---------- write freeze (cutover and rollback windows) ----------

let frozen: { promise: Promise<void>; release: () => void; since: number } | null = null;
let inflightWrites = 0;
let heldWrites = 0;

async function write<T>(fn: () => Promise<T>): Promise<T> {
  if (frozen) {
    heldWrites++;
    while (frozen) await frozen.promise;
  }
  inflightWrites++;
  try {
    return await fn();
  } finally {
    inflightWrites--;
  }
}

async function freeze(): Promise<{ waitedMs: number; held: number; writesDrained: boolean; inflightWrites: number; mirrorsFlushed: boolean }> {
  if (!frozen) {
    let release!: () => void;
    const promise = new Promise<void>((r) => (release = r));
    frozen = { promise, release, since: Date.now() };
    heldWrites = 0;
  }
  const t = Date.now();
  while (inflightWrites > 0 && Date.now() - t < 20_000) await Bun.sleep(5);
  const writesDrained = inflightWrites === 0;
  const mirrorsFlushed = await Promise.race([control.flushMirrors().then(() => true), Bun.sleep(20_000).then(() => false)]);
  return { waitedMs: Date.now() - t, held: heldWrites, writesDrained, inflightWrites, mirrorsFlushed };
}

function unfreeze(): { frozenMs: number; held: number } {
  if (!frozen) return { frozenMs: 0, held: 0 };
  const f = frozen;
  frozen = null;
  f.release();
  return { frozenMs: Date.now() - f.since, held: heldWrites };
}

/**
 * Retry a transaction that Firestore gave up on with ABORTED. runTransaction already retries contention a few
 * times; under this load the emulator also answers "Transaction lock timeout" now and then, with or without
 * Cinder (`DEMO_BASELINE_S=60 bun run.ts` measures that on plain Firestore), and a production app retries it.
 */
async function retryAborted<T>(fn: () => Promise<T>, attempts = 5): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if ((e as { code?: number }).code !== 10 || i >= attempts) throw e;
      await Bun.sleep(20 * i + Math.random() * 30);
    }
  }
}

// ---------- routes ----------

type Handler = (m: RegExpMatchArray, req: Request, url: URL) => Promise<Response>;
const json = (v: unknown, status = 200) => Response.json(v, { status });
const notFound = () => json({ error: "not found" }, 404);

const routes: [string, RegExp, Handler][] = [
  ["GET", /^\/users\/([\w-]+)$/, async (m) => {
    const s = await db().collection("users").doc(m[1]).get();
    return s.exists ? json({ id: s.id, ...s.data() }) : notFound();
  }],
  ["POST", /^\/users\/([\w-]+)\/visit$/, async (m) => {
    await write(() => db().doc(`users/${m[1]}`).update({ visits: FieldValue.increment(1), lastSeen: FieldValue.serverTimestamp() }));
    return json({ ok: true });
  }],
  ["GET", /^\/products$/, async (_m, _r, url) => {
    const q = db().collection("products").where("category", "==", url.searchParams.get("category") ?? "books").orderBy("price").limit(10);
    const snap = await q.get();
    return json(snap.docs.map((d) => ({ id: d.id, price: d.get("price") })));
  }],
  ["GET", /^\/products\/count$/, async (_m, _r, url) => {
    const agg = await db().collection("products").where("category", "==", url.searchParams.get("category") ?? "books").count().get();
    return json({ count: agg.data().count });
  }],
  ["GET", /^\/products\/([\w-]+)$/, async (m) => {
    const s = await db().doc(`products/${m[1]}`).get();
    return s.exists ? json({ id: s.id, ...s.data() }) : notFound();
  }],
  ["POST", /^\/orders$/, async (_m, req) => {
    const body = (await req.json()) as { user: string; items: { sku: string; qty: number }[] };
    // References are made inside write(): a write held by a freeze may run after the cutover, and a reference from
    // the Firestore instance of before the cutover cannot be used with the Postgres one (and the other way round).
    const id = await write(async () => {
      const fs = db();
      const ref = fs.collection("orders").doc();
      const batch = fs.batch();
      batch.set(ref, {
        user: body.user,
        userRef: fs.doc(`users/${body.user}`),
        items: body.items,
        total: body.items.reduce((s, i) => s + i.qty * 10, 0),
        status: "new",
        history: ["new"],
        createdAt: FieldValue.serverTimestamp(),
      });
      batch.set(ref.collection("events").doc(), { type: "created", at: FieldValue.serverTimestamp() });
      await batch.commit();
      return ref.id;
    });
    return json({ id }, 201);
  }],
  ["GET", /^\/orders$/, async (_m, _r, url) => {
    const snap = await db().collection("orders").where("user", "==", url.searchParams.get("user") ?? "").orderBy("createdAt", "desc").limit(5).get();
    return json(snap.docs.map((d) => ({ id: d.id, status: d.get("status") })));
  }],
  ["GET", /^\/orders\/([\w-]+)$/, async (m) => {
    const s = await db().doc(`orders/${m[1]}`).get();
    return s.exists ? json({ id: s.id, status: s.get("status"), history: s.get("history") }) : notFound();
  }],
  ["POST", /^\/orders\/([\w-]+)\/ship$/, async (m) => {
    await write(async () => {
      const fs = db();
      const ref = fs.doc(`orders/${m[1]}`);
      const batch = fs.batch();
      batch.update(ref, { status: "shipped", history: FieldValue.arrayUnion("shipped"), shippedAt: FieldValue.serverTimestamp() });
      batch.set(ref.collection("events").doc(), { type: "shipped", at: FieldValue.serverTimestamp() });
      await batch.commit();
    });
    return json({ ok: true });
  }],
  ["DELETE", /^\/orders\/([\w-]+)$/, async (m) => {
    await write(() => {
      const fs = db();
      return fs.recursiveDelete(fs.doc(`orders/${m[1]}`));
    });
    return json({ ok: true });
  }],
  ["POST", /^\/transfer$/, async (_m, req) => {
    const { from, to, amount } = (await req.json()) as { from: string; to: string; amount: number };
    const done = await write(() =>
      retryAborted(() => {
        const fs = db();
        return fs.runTransaction(async (tx) => {
          const a = fs.doc(`accounts/${from}`);
          const b = fs.doc(`accounts/${to}`);
          // Lock in a fixed order: two opposite transfers that lock a, b and b, a can wait on each other until the
          // emulator's lock timeout (production Firestore resolves that itself, the emulator does not).
          const [s1, s2] = from < to ? await tx.getAll(a, b) : await tx.getAll(b, a);
          const [sa, sb] = from < to ? [s1, s2] : [s2, s1];
          if ((sa.get("balance") as number) < amount) return false;
          tx.update(a, { balance: (sa.get("balance") as number) - amount, transfers: FieldValue.increment(1) });
          tx.update(b, { balance: (sb.get("balance") as number) + amount, transfers: FieldValue.increment(1) });
          return true;
        });
      })
    );
    return json({ ok: true, moved: done });
  }],
  ["GET", /^\/accounts\/([\w-]+)$/, async (m) => {
    const s = await db().doc(`accounts/${m[1]}`).get();
    return s.exists ? json({ id: s.id, balance: s.get("balance") }) : notFound();
  }],
  ["POST", /^\/counters\/([\w-]+)\/incr$/, async (m) => {
    await write(() => db().doc(`counters/${m[1]}`).set({ value: FieldValue.increment(1), at: FieldValue.serverTimestamp() }, { merge: true }));
    return json({ ok: true });
  }],
  ["GET", /^\/counters\/([\w-]+)$/, async (m) => {
    const s = await db().doc(`counters/${m[1]}`).get();
    return json({ value: s.get("value") ?? 0 });
  }],
  ["GET", /^\/settings$/, async () => {
    const s = await db().doc("settings/app").get();
    return json({ theme: s.get("theme"), features: s.get("features") });
  }],
  // ---- operator routes ----
  ["GET", /^\/healthz$/, async () => new Response("ok")],
  ["GET", /^\/admin\/state$/, async () => {
    control.refreshConfig();
    const c = control.getConfig();
    let failures = 0;
    try {
      failures = (await control.listFailures()).length;
    } catch {
      failures = -1;
    }
    return json({
      mode: control.modeFor("(default)"),
      configuredMode: c.modeByDb["(default)"] ?? c.mode,
      killSwitch: c.killSwitch,
      shadowReadRate: c.shadowReadRate,
      reads: Object.fromEntries(Object.keys(c.collections).map((k) => [k, control.readSourceFor("(default)", k)])),
      stats: control.switchStats,
      mirrorFailures: failures,
      frozen: !!frozen,
      inflightWrites,
    });
  }],
  ["POST", /^\/admin\/freeze$/, async () => json(await freeze())],
  ["POST", /^\/admin\/unfreeze$/, async () => json(unfreeze())],
];

Bun.serve({
  port: Number(process.env.APP_PORT ?? 8475),
  hostname: "127.0.0.1",
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    for (const [method, re, h] of routes) {
      if (method !== req.method) continue;
      const m = url.pathname.match(re);
      if (!m) continue;
      try {
        return await h(m, req, url);
      } catch (e) {
        console.error(JSON.stringify({ msg: "request failed", method, path: url.pathname, error: String((e as Error)?.message ?? e).slice(0, 300) }));
        return json({ error: String((e as Error)?.message ?? e) }, 500);
      }
    }
    return notFound();
  },
});
console.log(JSON.stringify({ msg: "shop app listening", port: Number(process.env.APP_PORT ?? 8475), mode: control.modeFor("(default)") }));
