// Load generator: keeps reading and writing through the shop app's HTTP API for the whole migration.
//
// Every request counts: a non-2xx answer (other than an expected 404) or a network error is a failed request.
// Besides counting, it keeps a ledger of what the app acknowledged, which the demo checks at the end against both
// databases: every acknowledged counter increment and visit, every order created and deleted, and the invariant
// that transfers never create or destroy money. It also checks read-your-writes: an order it created must be
// readable right after, whatever backend serves the read at that moment.
//
// Settings: LOAD_RPS (target requests per second, default 400), LOAD_WORKERS (concurrent requests, default 16).
// Control (127.0.0.1:LOAD_PORT): GET /stats, POST /phase {"name"}, POST /stop (returns the final ledger).

import { ACCOUNTS, COUNTERS, CATEGORIES, PRODUCTS, USERS, accountId, counterId, productId, rng, userId } from "../app/data";

const APP = process.env.APP_URL ?? "http://127.0.0.1:8475";
const PORT = Number(process.env.LOAD_PORT ?? 8476);
const WORKERS = Number(process.env.LOAD_WORKERS ?? 16);
const TIMEOUT_MS = 60_000;

type Op = "getUser" | "visit" | "listProducts" | "countProducts" | "getProduct" | "createOrder" | "getOrder" | "shipOrder" | "deleteOrder" | "listOrders" | "transfer" | "getAccount" | "incr" | "getCounter" | "settings";
const WEIGHTS: [Op, number][] = [
  ["getUser", 16], ["visit", 8], ["listProducts", 10], ["countProducts", 2], ["getProduct", 10],
  ["createOrder", 8], ["getOrder", 8], ["shipOrder", 4], ["deleteOrder", 3], ["listOrders", 6],
  ["transfer", 3], ["getAccount", 5], ["incr", 8], ["getCounter", 3], ["settings", 4],
];
const WRITE_OPS = new Set<Op>(["visit", "createOrder", "shipOrder", "deleteOrder", "transfer", "incr"]);
// Readers and writers are separate workers, so a write held by a freeze never holds up reads behind it.
const POOLS = {
  read: WEIGHTS.filter(([op]) => !WRITE_OPS.has(op)),
  write: WEIGHTS.filter(([op]) => WRITE_OPS.has(op)),
};
const sum = (ws: [Op, number][]) => ws.reduce((s, [, w]) => s + w, 0);

const stats = {
  requests: 0,
  ok: 0,
  failed: 0,
  reads: 0,
  writes: 0,
  readYourWritesMisses: 0,
  staleReads: 0,
  failuresByOp: {} as Record<string, number>,
  lastErrors: [] as string[],
  latencies: [] as number[],
  maxLatencyMs: 0,
  phases: {} as Record<string, { requests: number; failed: number; maxLatencyMs: number; staleReads: number }>,
};
let phase = "start";
const ledger = {
  counters: {} as Record<string, number>,
  visits: 0,
  ordersAlive: new Set<string>(),
  ordersDeleted: new Set<string>(),
  ordersUnknown: new Set<string>(),
  transfers: 0,
};

let running = true;
const r = rng(Number(process.env.LOAD_SEED ?? 7));
const pick = <T>(n: number, f: (i: number) => T) => f(Math.floor(r() * n));

function chooseOp(kind: "read" | "write"): Op {
  const ws = POOLS[kind];
  let x = r() * sum(ws);
  for (const [op, w] of ws) if ((x -= w) < 0) return op;
  return ws[0][0];
}

async function call(op: Op, method: string, path: string, body?: unknown, allow404 = false): Promise<{ status: number; json: any }> {
  const t = performance.now();
  stats.requests++;
  const ph = (stats.phases[phase] ??= { requests: 0, failed: 0, maxLatencyMs: 0, staleReads: 0 });
  ph.requests++;
  const isWrite = method !== "GET";
  if (isWrite) stats.writes++;
  else stats.reads++;
  try {
    const res = await fetch(APP + path, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok && !(allow404 && res.status === 404)) throw new Error(`${res.status} ${JSON.stringify(json).slice(0, 200)}`);
    stats.ok++;
    return { status: res.status, json };
  } catch (e) {
    stats.failed++;
    ph.failed++;
    stats.failuresByOp[op] = (stats.failuresByOp[op] ?? 0) + 1;
    stats.lastErrors = [...stats.lastErrors, `${phase} ${op} ${path}: ${String((e as Error).message).slice(0, 200)}`].slice(-10);
    throw e;
  } finally {
    const ms = performance.now() - t;
    stats.latencies.push(ms);
    if (stats.latencies.length > 200_000) stats.latencies.splice(0, 100_000);
    stats.maxLatencyMs = Math.max(stats.maxLatencyMs, ms);
    ph.maxLatencyMs = Math.max(ph.maxLatencyMs, ms);
  }
}

function anyAlive(): string | null {
  if (!ledger.ordersAlive.size) return null;
  const i = Math.floor(r() * ledger.ordersAlive.size);
  let k = 0;
  for (const id of ledger.ordersAlive) if (k++ === i) return id;
  return null;
}

/** Orders being shipped right now must not be deleted at the same time (the ledger would be ambiguous). */
const busy = new Set<string>();

async function once(kind: "read" | "write"): Promise<void> {
  const op = chooseOp(kind);
  switch (op) {
    case "getUser":
      return void (await call(op, "GET", `/users/${pick(USERS, userId)}`));
    case "visit":
      await call(op, "POST", `/users/${pick(USERS, userId)}/visit`);
      ledger.visits++;
      return;
    case "listProducts":
      return void (await call(op, "GET", `/products?category=${pick(CATEGORIES.length, (i) => CATEGORIES[i])}`));
    case "countProducts":
      return void (await call(op, "GET", `/products/count?category=${pick(CATEGORIES.length, (i) => CATEGORIES[i])}`));
    case "getProduct":
      return void (await call(op, "GET", `/products/${pick(PRODUCTS, productId)}`));
    case "createOrder": {
      const res = await call(op, "POST", "/orders", { user: pick(USERS, userId), items: [{ sku: pick(PRODUCTS, productId), qty: 1 + Math.floor(r() * 3) }] });
      ledger.ordersAlive.add(res.json.id);
      return;
    }
    case "getOrder": {
      const id = anyAlive();
      if (!id) return;
      const res = await call(op, "GET", `/orders/${id}`, undefined, true);
      if (res.status === 404 && ledger.ordersAlive.has(id)) {
        stats.readYourWritesMisses++;
        stats.lastErrors = [...stats.lastErrors, `${phase} read-your-writes miss: orders/${id}`].slice(-10);
      }
      return;
    }
    case "shipOrder": {
      const id = anyAlive();
      if (!id || busy.has(id)) return;
      busy.add(id);
      try {
        await call(op, "POST", `/orders/${id}/ship`);
      } finally {
        busy.delete(id);
      }
      return;
    }
    case "deleteOrder": {
      const id = anyAlive();
      if (!id || busy.has(id)) return;
      ledger.ordersAlive.delete(id);
      try {
        await call(op, "DELETE", `/orders/${id}`);
        ledger.ordersDeleted.add(id);
      } catch {
        ledger.ordersUnknown.add(id);
      }
      return;
    }
    case "listOrders":
      return void (await call(op, "GET", `/orders?user=${pick(USERS, userId)}`));
    case "transfer": {
      const from = pick(ACCOUNTS, accountId);
      let to = pick(ACCOUNTS, accountId);
      if (to === from) to = accountId((Number(from.slice(1)) + 1) % ACCOUNTS);
      const res = await call(op, "POST", "/transfer", { from, to, amount: 1 + Math.floor(r() * 50) });
      if (res.json?.moved) ledger.transfers++;
      return;
    }
    case "getAccount":
      return void (await call(op, "GET", `/accounts/${pick(ACCOUNTS, accountId)}`));
    case "incr": {
      const c = pick(COUNTERS, counterId);
      await call(op, "POST", `/counters/${c}/incr`);
      ledger.counters[c] = (ledger.counters[c] ?? 0) + 1;
      return;
    }
    case "getCounter": {
      // Increments acknowledged before this read started must all be visible (monotonic reads).
      const c = pick(COUNTERS, counterId);
      const before = ledger.counters[c] ?? 0;
      const res = await call(op, "GET", `/counters/${c}`);
      if (res.json.value < before) {
        stats.staleReads++;
        stats.phases[phase].staleReads++;
        stats.lastErrors = [...stats.lastErrors, `${phase} stale read: counters/${c} = ${res.json.value}, ${before} increments acknowledged before the read`].slice(-10);
      }
      return;
    }
    case "settings":
      return void (await call(op, "GET", "/settings"));
  }
}

// A steady request rate, like real traffic, so every run sees the same load whatever the machine. The default
// stays well inside what the emulator's event delivery (one change event at a time) can carry to the live copy.
const RPS = Number(process.env.LOAD_RPS ?? 400);
let nextAt = performance.now();
async function slot(): Promise<void> {
  const now = performance.now();
  nextAt = Math.max(nextAt + 1000 / RPS, now - 50);
  if (nextAt > now) await Bun.sleep(nextAt - now);
}

async function worker(kind: "read" | "write"): Promise<void> {
  while (running) {
    await slot();
    if (!running) break;
    try {
      await once(kind);
    } catch {
      // counted in call(); keep going
    }
  }
}

function pct(p: number): number {
  if (!stats.latencies.length) return 0;
  const s = [...stats.latencies].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] * 10) / 10;
}

function snapshot() {
  const { latencies, ...rest } = stats;
  return { ...rest, phase, p50Ms: pct(50), p95Ms: pct(95), p99Ms: pct(99), maxLatencyMs: Math.round(stats.maxLatencyMs) };
}

function ledgerJson() {
  return {
    counters: ledger.counters,
    visits: ledger.visits,
    ordersAlive: [...ledger.ordersAlive],
    ordersDeleted: [...ledger.ordersDeleted],
    ordersUnknown: [...ledger.ordersUnknown],
    transfers: ledger.transfers,
  };
}

const writers = Math.max(1, Math.round((WORKERS * sum(POOLS.write)) / sum(WEIGHTS)));
const workers = Array.from({ length: WORKERS }, (_, i) => worker(i < writers ? "write" : "read"));

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/stats") return Response.json(snapshot());
    if (url.pathname === "/phase" && req.method === "POST") {
      phase = ((await req.json()) as { name: string }).name;
      return Response.json({ phase });
    }
    if (url.pathname === "/ledger") return Response.json(ledgerJson());
    if (url.pathname === "/stop" && req.method === "POST") {
      running = false;
      await Promise.all(workers);
      return Response.json({ stats: snapshot(), ledger: ledgerJson() });
    }
    return new Response(null, { status: 404 });
  },
});
console.log(JSON.stringify({ msg: "load generator running", workers: WORKERS, rps: RPS, app: APP }));
