// The admin console end to end in a real headless Chromium, against `cinder serve --roles all` on a throwaway
// database: sign in behind the admin token, browse collections and subcollections, filter with a query, edit
// typed fields, delete with confirmation, disable a user, download a file, and replay dead letters (one from its
// dialog, then the rest in bulk, each after a confirmation) through the functions role.
//
// With CINDER_SCREENSHOTS=<dir> it also writes the README screenshots there (docs/images in the repo).
// Skipped when no Chromium is found: set CINDER_TEST_CHROMIUM to a Chromium or chrome-headless-shell binary, or
// install one with `bunx playwright-core install chromium-headless-shell`. Synthetic data only.
import { afterAll as _afterAll, beforeAll as _beforeAll, describe as _describe, expect, test as _test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import type { Rule } from "@cinderdb/policy";
import { DocStore, Timestamp } from "@cinderdb/core";
import { createTestDb, pgGate, requireService, type TestDb } from "@cinderdb/core/testing";
import type { CinderConfig } from "../config";
import { migrateRoles, parseRoles, startCinder, type RunningCinder } from "../roles";

function findChromium(): string | null {
  if (process.env.CINDER_TEST_CHROMIUM) return existsSync(process.env.CINDER_TEST_CHROMIUM) ? process.env.CINDER_TEST_CHROMIUM : null;
  const roots = [join(homedir(), "Library/Caches/ms-playwright"), join(homedir(), ".cache/ms-playwright"), process.env.PLAYWRIGHT_BROWSERS_PATH ?? ""].filter((r) => r && existsSync(r));
  for (const root of roots) {
    for (const d of readdirSync(root).filter((x) => x.startsWith("chromium_headless_shell-")).sort().reverse()) {
      for (const plat of readdirSync(join(root, d))) {
        const bin = join(root, d, plat, "chrome-headless-shell");
        if (existsSync(bin)) return bin;
      }
    }
  }
  return null;
}

const CHROMIUM = findChromium();
requireService(!!CHROMIUM, "a headless Chromium", "bunx playwright-core install chromium-headless-shell, or set CINDER_TEST_CHROMIUM");
const gated = await pgGate({ afterAll: _afterAll, beforeAll: _beforeAll, describe: _describe, test: _test });
const { afterAll, beforeAll, describe, test } = CHROMIUM ? gated : { ...gated, describe: _describe.skip };
if (!CHROMIUM) console.warn("console e2e: no Chromium found, skipped (set CINDER_TEST_CHROMIUM)");

const SHOTS = process.env.CINDER_SCREENSHOTS || null;
const TOKEN = "console-" + "t".repeat(40);
let db: TestDb;
let running: RunningCinder;
let browser: Browser;
let page: Page;
let base = "";
let dir = "";
let store: DocStore;
let writer: ReturnType<typeof setInterval> | null = null;
const quiet = () => {};

const rules: Rule[] = [{ name: "posts", pattern: "posts/{id}", read: (r) => !!r.v.uid, create: (r) => !!r.v.uid }];
const config: CinderConfig = { rules, functions: join(import.meta.dir, "fixtures", "functions-app"), storage: { authorize: () => false }, auth: { options: { rateLimit: false } } };

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s: any = createServer();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => res(port));
    });
  });
}

async function api(method: string, path: string, body?: unknown, raw?: { data: Uint8Array | string; type: string }) {
  const login = await fetch(base + "/console/api/login", { method: "POST", headers: { "x-cinder-console": "1", "content-type": "application/json" }, body: JSON.stringify({ token: TOKEN }) });
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const r = await fetch(base + "/console/api" + path, {
    method,
    headers: { cookie, "x-cinder-console": "1", "content-type": raw ? raw.type : "application/json" },
    body: raw ? (raw.data as BodyInit) : body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  return r.json();
}

const ts = (iso: string) => Timestamp.fromDate(new Date(iso));

async function seed() {
  store = new DocStore(db.pool);
  const suppliers = [
    { id: "lavazza", name: "Lavazza", country: "IT" },
    { id: "hario", name: "Hario", country: "JP" },
    { id: "fellow", name: "Fellow", country: "US" },
  ];
  const products = [
    ["p-espresso-blend", "Espresso Blend 1kg", 24.5, "coffee", 182, ["dark", "blend"], "lavazza"],
    ["p-ethiopia-guji", "Ethiopia Guji 250g", 16.9, "coffee", 64, ["light", "single-origin"], "lavazza"],
    ["p-v60-dripper", "V60 Ceramic Dripper", 29, "brewing", 41, ["pour-over"], "hario"],
    ["p-stagg-kettle", "Stagg EKG Kettle", 165, "brewing", 12, ["electric", "gooseneck"], "fellow"],
    ["p-ode-grinder", "Ode Brew Grinder", 345, "grinders", 7, ["burr"], "fellow"],
    ["p-filter-papers", "V60 Filter Papers x100", 6.5, "brewing", 530, ["paper"], "hario"],
    ["p-colombia-huila", "Colombia Huila 250g", 15.5, "coffee", 98, ["medium", "single-origin"], "lavazza"],
    ["p-glass-server", "Range Server 600ml", 22, "brewing", 33, ["glass"], "hario"],
    ["p-decaf-swiss", "Swiss Water Decaf 500g", 18, "coffee", 0, ["decaf"], "lavazza"],
  ] as const;
  const ops: any[] = suppliers.map((s) => ({ op: "set", path: `suppliers/${s.id}`, data: { name: s.name, country: s.country } }));
  products.forEach(([id, name, price, category, stock, tags, sup], i) =>
    ops.push({
      op: "set",
      path: `products/${id}`,
      data: {
        name,
        price,
        category,
        stock,
        active: stock > 0,
        tags: [...tags],
        createdAt: ts(`2026-0${(i % 9) + 1}-1${i}T09:30:00Z`),
        dimensions: { weightGrams: 250 + i * 110, fragile: category === "brewing" },
        supplier: { __t: "ref", p: `suppliers/${sup}` },
        rating: { average: (41 + (i % 8)) / 10, count: 12 + i * 17 },
      },
    })
  );
  const customers = ["ada", "grace", "linus", "margaret", "alan", "katherine"];
  for (let i = 0; i < 14; i++) {
    const id = `ord-2026-${String(1040 + i)}`;
    ops.push({ op: "set", path: `orders/${id}`, data: { customer: customers[i % customers.length], status: ["paid", "shipped", "delivered", "refunded"][i % 4], total: 20 + i * 13.25, placedAt: ts(`2026-12-${String(10 + (i % 15)).padStart(2, "0")}T1${i % 10}:05:00Z`), shipTo: { city: ["Cairo", "Berlin", "Lisbon", "Austin"][i % 4], country: ["EG", "DE", "PT", "US"][i % 4] } } });
    ops.push({ op: "set", path: `orders/${id}/items/1`, data: { product: { __t: "ref", p: `products/${products[i % products.length][0]}` }, qty: 1 + (i % 3) } });
  }
  for (const c of customers) ops.push({ op: "set", path: `customers/${c}`, data: { name: c[0].toUpperCase() + c.slice(1), plan: c.length > 4 ? "pro" : "free", newsletter: c.length % 2 === 0, location: { __t: "geo", lat: 30 + c.length, lng: 31 - c.length } } });
  ops.push({ op: "set", path: "rooms/general", data: { title: "General", members: 6 } });
  ops.push({ op: "set", path: "rooms/general/messages/m1", data: { text: "Is the Guji back in stock?", from: "ada", at: ts("2026-12-24T08:00:00Z") } });
  await store.commit(ops);
}

async function seedUsers() {
  const people = [
    ["ada@example.com", "Ada Lovelace"],
    ["grace@example.com", "Grace Hopper"],
    ["linus@example.com", "Linus Torvalds"],
    ["margaret@example.com", "Margaret Hamilton"],
    ["alan@example.com", "Alan Turing"],
    ["katherine@example.com", "Katherine Johnson"],
  ];
  for (const [email, displayName] of people) await api("POST", "/users", { email, password: "e2e-password-123", displayName });
  // A sign-in each for three of them, so "Signed in" has values.
  for (const email of ["ada@example.com", "grace@example.com", "alan@example.com"]) {
    await fetch(base + "/api/auth/sign-in/email", { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify({ email, password: "e2e-password-123" }) });
  }
  const grace = (await api("GET", "/users?q=grace")).users[0];
  await api("PATCH", `/users/${grace.uid}`, { customClaims: { admin: true } });
}

async function seedFiles() {
  // Product photos rendered by the browser itself, so the storage preview shows real images.
  const p = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const hues = [["#f6d365", "#fda085"], ["#a1c4fd", "#c2e9fb"], ["#d4fc79", "#96e6a1"], ["#fbc2eb", "#a6c1ee"]];
  const names = ["espresso-blend.png", "v60-dripper.png", "stagg-kettle.png", "ode-grinder.png"];
  for (let i = 0; i < names.length; i++) {
    await p.setContent(
      `<body style="margin:0"><div style="width:800px;height:600px;background:linear-gradient(135deg,${hues[i][0]},${hues[i][1]});display:grid;place-items:center;font:600 54px -apple-system,Helvetica,sans-serif;color:rgba(0,0,0,.55)">${names[i].replace(".png", "").replace("-", " ")}</div></body>`
    );
    const png = await p.screenshot({ type: "png" });
    await api("PUT", `/storage/upload?bucket=default&path=products/${names[i]}`, undefined, { data: new Uint8Array(png), type: "image/png" });
  }
  await p.close();
  await api("PUT", "/storage/upload?bucket=default&path=exports/orders-2026-12.csv", undefined, { data: "id,total\nord-2026-1040,20.00\n", type: "text/csv" });
  await api("PUT", "/storage/upload?bucket=default&path=invoices/ord-2026-1040.txt", undefined, { data: "Invoice ord-2026-1040\nTotal: 20.00\n", type: "text/plain" });
  await api("PUT", "/storage/upload?bucket=default&path=robots.txt", undefined, { data: "User-agent: *\n", type: "text/plain" });
}

async function seedMigration() {
  const [{ ensureCdcSchema }, { BACKFILL_SCHEMA_SQL }] = await Promise.all([import("@cinderdb/sync/schema"), import("@cinderdb/backfill/pg-util")]);
  await ensureCdcSchema(db.pool);
  await db.pool.query(BACKFILL_SCHEMA_SQL);
  // Everything but customers came over from Firestore; two orders were written on Postgres since.
  await db.pool.query(
    `insert into cdc_ledger (path, src_us, deleted, event_id, row_version, applied_at)
     select path, 1, false, 'backfill:initial', case when path in ('orders/ord-2026-1041', 'orders/ord-2026-1046') then version - 1 else version end, now() - interval '3 minutes'
       from docstore_docs where coll_id <> 'customers'`
  );
  await db.pool.query(`insert into cdc_authority (authority, note) values ('firestore', 'mirror phase')`);
  await db.pool.query(
    `insert into cdc_minute_stats (minute, received, applied, stale, skipped, lag_ms_max, lag_ms_sum)
     select date_trunc('minute', now()) - make_interval(mins => g), r, r - 2, 1, 1, 300 + (g * 37) % 900, r * (180 + (g * 13) % 120)
       from (select g, 40 + ((g * 7919) % 61) as r from generate_series(0, 59) g) x`
  );
  await db.pool.query(`insert into docstore_backfill_jobs (job, source_kind, shards, created_at, finished_at) values ('initial', 'export', '["s0","s1","s2","s3"]', now() - interval '2 hours', now() - interval '95 minutes')`);
  await db.pool.query(`insert into docstore_backfill_shards (job, shard, done, docs) select 'initial', 's' || g, true, 9 + g from generate_series(0, 3) g`);
}

beforeAll(async () => {
  db = await createTestDb();
  dir = mkdtempSync(join(tmpdir(), "cinder-console-e2e-"));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const env = {
    CINDER_DATABASE_URL: db.url,
    CINDER_SERVER_TOKEN: "server-" + "s".repeat(40),
    BETTER_AUTH_SECRET: "auth-secret-" + "a".repeat(40),
    BETTER_AUTH_URL: base,
    CINDER_STORAGE_SECRET: "storage-secret-" + "b".repeat(40),
    CINDER_STORAGE_DIR: dir,
    CINDER_CONSOLE_TOKEN: TOKEN,
    CINDER_PROJECT_ID: "acme-coffee",
  };
  const roles = parseRoles("all", true);
  await migrateRoles({ config, configDir: import.meta.dir, roles, env, log: quiet });
  running = await startCinder({ config, configDir: import.meta.dir, roles, env, log: quiet });
  await running.listen(port, "127.0.0.1");
  browser = await chromium.launch({ executablePath: CHROMIUM!, headless: true });
  await seed();
  await seedUsers();
  await seedFiles();
  await seedMigration();
  // Function activity: one delivered post and one that dead-letters.
  await store.commit([{ op: "set", path: "posts/welcome", data: { title: "Welcome" } }, { op: "set", path: "posts/boom-launch", data: { title: "Launch" } }]);
  // A storage event the thumbnail function fails on (the outbox, as the storage server publishes it).
  const { publishEvent } = await import("@cinderdb/triggers/events");
  const now = new Date().toISOString();
  await publishEvent(db.pool, "storage.object.finalized", "default/uploads/bad-scan.tiff", { bucket: "default", name: "uploads/bad-scan.tiff", size: "48213", contentType: "image/tiff", generation: "1", metageneration: "1", timeCreated: now, updated: now, metadata: {} });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1, acceptDownloads: true });
  page = await ctx.newPage();
  page.setDefaultTimeout(10_000);
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
}, 120_000);

afterAll(async () => {
  if (writer) clearInterval(writer);
  await browser?.close().catch(() => {});
  await running?.close();
  await db?.drop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function shot(name: string) {
  if (!SHOTS) return;
  await page.waitForTimeout(250);
  // Toasts from earlier steps would clutter the picture.
  await page.addStyleTag({ content: ".toast-wrap { display: none !important; }" });
  await page.screenshot({ path: join(SHOTS, `console-${name}.png`) });
  await page.evaluate(() => document.querySelectorAll("style").forEach((s) => s.textContent?.includes(".toast-wrap { display: none") && s.remove()));
}

describe("console in a browser", () => {
  test("refuses a wrong admin token, then signs in", async () => {
    await page.goto(base + "/console/");
    await page.getByLabel("Admin token").fill("not-the-token");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByText("That admin token is not right.").waitFor();
    if (SHOTS) {
      await page.getByLabel("Admin token").fill("");
      await page.reload();
      await shot("login");
    }
    await page.getByLabel("Admin token").fill(TOKEN);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("link", { name: "Overview", exact: true }).waitFor();
    await page.getByText("Largest collections").waitFor();
    await page.waitForFunction(() => !document.querySelector(".spin"));
    await shot("overview");
  });

  test("browses collections, documents and subcollections", async () => {
    await page.getByRole("link", { name: "Data", exact: true }).click();
    await page.locator(".col-item", { hasText: "products" }).click();
    await page.locator(".col-item", { hasText: "p-ethiopia-guji" }).click();
    await page.locator(".f-row", { hasText: "Ethiopia Guji 250g" }).waitFor();
    await page.locator(".f-row", { hasText: "supplier" }).waitFor();
    await expect(page.locator(".f-row", { hasText: "supplier" }).locator(".v-reference").innerText()).resolves.toBe("/suppliers/lavazza");
    await shot("data");
    // Subcollections: an order's items.
    await page.goto(base + "/console/#/data/orders/ord-2026-1042");
    await page.locator(".subcols .col-item", { hasText: "items" }).click();
    await page.locator(".col-item", { hasText: /^1$/ }).click();
    await page.locator(".f-row", { hasText: "qty" }).waitFor();
    await expect(page.locator(".crumbs").innerText()).resolves.toContain("items");
  });

  test("filters a collection with a query", async () => {
    await page.goto(base + "/console/#/data/products");
    await page.locator(".col-item", { hasText: "p-espresso-blend" }).waitFor();
    await page.getByRole("button", { name: "Filter" }).click();
    await page.getByLabel("Filter field").fill("category");
    await page.getByLabel("Filter value").fill("brewing");
    await page.getByLabel("Order by field").fill("price");
    await page.getByLabel("Direction").selectOption("desc");
    await page.getByRole("button", { name: "Apply" }).click();
    await page.getByText("4 results").waitFor();
    const ids = await page.locator(".columns .col").nth(1).locator(".col-item").allInnerTexts();
    expect(ids.map((s) => s.trim())).toEqual(["p-stagg-kettle", "p-v60-dripper", "p-glass-server", "p-filter-papers"]);
    await page.locator(".col-item", { hasText: "p-stagg-kettle" }).click();
    await page.locator(".f-row", { hasText: "Stagg EKG Kettle" }).waitFor();
    await shot("query");
    await page.getByRole("button", { name: "Clear" }).click();
    await page.locator(".col-item", { hasText: "p-espresso-blend" }).waitFor();
  });

  test("edits typed fields and saves them", async () => {
    await page.goto(base + "/console/#/data/products/p-decaf-swiss");
    await page.locator(".f-row", { hasText: "Swiss Water Decaf" }).waitFor();
    await page.getByRole("button", { name: "Edit" }).click();
    const row = (name: string) => page.locator(".modal .fe-row").filter({ has: page.locator(`input[aria-label="Field name"][value="${name}"]`) });
    await row("stock").getByLabel("Value").fill("25");
    await row("active").getByLabel("Value").selectOption("true");
    await page.getByRole("button", { name: "Add field" }).last().click();
    const fresh = page.locator(".modal .fe-row").last();
    await fresh.getByLabel("Field name").fill("restockedAt");
    await fresh.getByLabel("Type").selectOption("timestamp");
    await fresh.getByLabel("Value").fill("2026-12-26T10:00:00Z");
    if (SHOTS) await shot("edit");
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByText("Document saved").waitFor();
    const doc = await store.get("products/p-decaf-swiss");
    expect(doc!.data.stock).toBe(25);
    expect(doc!.data.active).toBe(true);
    expect((doc!.data.restockedAt as any).__t).toBe("ts");
    expect(doc!.data.name).toBe("Swiss Water Decaf 500g");
    await page.locator(".f-row", { hasText: "restockedAt" }).waitFor();
  });

  test("deletes a document only after confirming", async () => {
    await page.goto(base + "/console/#/data/rooms/general");
    await page.locator(".f-row", { hasText: "General" }).waitFor();
    await page.getByRole("button", { name: "Document actions" }).click();
    await page.getByRole("button", { name: "Delete document" }).click();
    const dialog = page.getByRole("dialog", { name: "Delete document?" });
    await dialog.waitFor();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    expect(await store.get("rooms/general")).not.toBeNull();
    await page.getByRole("button", { name: "Document actions" }).click();
    await page.getByRole("button", { name: "Delete document" }).click();
    await dialog.getByText("Also delete its 1 subcollection").click();
    await dialog.getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByText("Deleted 2 documents").waitFor();
    expect(await store.get("rooms/general")).toBeNull();
    expect(await store.get("rooms/general/messages/m1")).toBeNull();
  });

  test("disables a user", async () => {
    await page.getByRole("link", { name: "Users", exact: true }).click();
    await page.getByText("linus@example.com").waitFor();
    await shot("users");
    await page.getByRole("button", { name: "Actions for linus@example.com" }).click();
    await page.getByRole("button", { name: "Disable account" }).click();
    await page.locator("tr", { hasText: "linus@example.com" }).getByText("Disabled").waitFor();
    const users = await api("GET", "/users?q=linus");
    expect(users.users[0].disabled).toBe(true);
  });

  test("previews and downloads a file", async () => {
    await page.getByRole("link", { name: "Storage", exact: true }).click();
    await page.locator("tr", { hasText: "products/" }).click();
    await page.locator("tr", { hasText: "stagg-kettle.png" }).click();
    await page.locator(".preview img").waitFor();
    await page.waitForFunction(() => (document.querySelector(".preview img") as HTMLImageElement | null)?.complete === true);
    await shot("storage");
    await page.getByRole("link", { name: "gs://default" }).click();
    await page.locator("tr", { hasText: "invoices/" }).click();
    await page.locator("tr", { hasText: "ord-2026-1040.txt" }).click();
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download", exact: true }).click()]);
    expect(download.suggestedFilename()).toBe("ord-2026-1040.txt");
    const path = await download.path();
    expect(readFileSync(path!, "utf8")).toBe("Invoice ord-2026-1040\nTotal: 20.00\n");
  });

  test("streams live changes", async () => {
    await page.getByRole("link", { name: "Live changes", exact: true }).click();
    await page.getByText("Streaming").waitFor();
    let n = 0;
    writer = setInterval(() => {
      n++;
      const id = `ord-2026-${2000 + n}`;
      const ops: any[] = n % 4 === 0 ? [{ op: "delete", path: `orders/ord-2026-${2000 + n - 3}` }] : [{ op: "set", path: `orders/${id}`, data: { total: n, status: "paid" } }];
      if (n % 3 === 0) ops.push({ op: "set", path: "products/p-espresso-blend", data: { stock: 182 - n } }, { op: "set", path: "customers/ada", data: { lastSeen: n } });
      store.commit(ops).catch(() => {});
    }, 250);
    await page.locator(".live-row", { hasText: "ord-2026-2002" }).waitFor({ timeout: 10_000 });
    await page.locator(".live-row .badge", { hasText: "deleted" }).first().waitFor({ timeout: 10_000 });
    await page.waitForTimeout(1500);
    clearInterval(writer);
    writer = null;
    await page.waitForTimeout(900);
    await shot("live");
  });

  test("shows migration status per collection", async () => {
    await page.getByRole("link", { name: "Migration", exact: true }).click();
    await page.getByText("Firestore is the source of truth").waitFor();
    await page.locator("tr", { hasText: "customers" }).waitFor();
    await shot("migration");
  });

  test("shows trigger cursors and dead letters", async () => {
    await page.getByRole("link", { name: "Functions", exact: true }).click();
    for (let i = 0; i < 50; i++) {
      if ((await page.locator("tr", { hasText: "posts/boom-launch" }).count()) && (await page.locator("tr", { hasText: "bad-scan.tiff" }).count())) break;
      await page.waitForTimeout(200);
      await page.getByRole("button", { name: "Refresh" }).click();
    }
    await page.locator("tr", { hasText: "posts/boom-launch" }).waitFor();
    await page.locator("tr", { hasText: "default/uploads/bad-scan.tiff" }).waitFor();
    await shot("functions");
    await page.locator("tr", { hasText: "posts/boom-launch" }).click();
    await page.getByRole("dialog", { name: "Dead letter" }).getByText("boom on purpose").first().waitFor();
  });

  test("replays one dead letter from its dialog: it fails again, and says so", async () => {
    const dialog = page.getByRole("dialog", { name: "Dead letter" });
    await dialog.getByRole("button", { name: "Replay" }).click();
    const confirm = page.getByRole("dialog", { name: "Replay this dead letter?" });
    await confirm.getByText("recorded in the audit log").waitFor();
    await confirm.getByRole("button", { name: "Replay" }).click();
    // The functions role picks the request up on its next poll; the handler still throws.
    await dialog.getByText("replay failed").waitFor({ timeout: 20_000 });
    await dialog.locator("pre", { hasText: "boom on purpose" }).first().waitFor();
    const audit = (await db.pool.query(`select action, actor, target, result from cinder_console_audit order by id`)).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: "dead_letters.replay", target: { source: "trigger", ids: [expect.any(Number)] }, result: { requested: 1 } });
    expect(audit[0].actor).toMatch(/^admin-token-1\//);
    await page.keyboard.press("Escape");
  }, 60_000);

  test("replays every open dead letter after a confirmation, and they succeed once fixed", async () => {
    await store.commit([{ op: "set", path: "flags/markSeen", data: { fixed: true } }]);
    const row = page.locator("tr", { hasText: "posts/boom-launch" });
    await row.getByRole("checkbox").check();
    await page.getByRole("button", { name: "Replay selected (1)" }).waitFor();
    // Cancel leaves everything as it was.
    await page.getByRole("button", { name: "Replay all open" }).click();
    await page.getByRole("dialog", { name: /^Replay all 2 open dead letters\?$/ }).getByRole("button", { name: "Cancel" }).click();
    expect(await page.locator("tr", { hasText: "replay waiting" }).count()).toBe(0);
    await page.getByRole("button", { name: "Replay selected (1)" }).click();
    await page.getByRole("dialog", { name: "Replay this dead letter?" }).getByRole("button", { name: "Replay" }).click();
    await row.getByText("replayed").waitFor({ timeout: 20_000 });
    expect((await store.get("posts/boom-launch"))?.data.seen).toBe(true);
    // The storage event's handler still fails: bulk replay marks it, the host runs it, and it shows as failed.
    await page.getByRole("button", { name: "Replay all open" }).click();
    await page.getByRole("dialog", { name: "Replay the open dead letter?" }).getByRole("button", { name: "Replay" }).click();
    await page.locator("tr", { hasText: "bad-scan.tiff" }).getByText("replay failed").waitFor({ timeout: 20_000 });
    const audit = (await db.pool.query(`select target from cinder_console_audit order by id`)).rows.map((r) => r.target);
    expect(audit[1]).toEqual({ source: "trigger", database: "(default)", ids: [expect.any(Number)] });
    // "Replay all open" asks for both kinds at once, so either may be recorded first.
    expect(audit.slice(2).sort((x, y) => x.source.localeCompare(y.source))).toEqual([
      { source: "event", all: true },
      { source: "trigger", database: "(default)", all: true },
    ]);
  }, 60_000);

  test("signs out", async () => {
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByLabel("Admin token").waitFor();
    const r = await page.evaluate(async () => (await fetch("/console/api/overview")).status);
    expect(r).toBe(401);
  });
});
