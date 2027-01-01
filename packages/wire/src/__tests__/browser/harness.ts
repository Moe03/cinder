// A real Chromium (playwright-core, headless shell from the Playwright cache or CINDER_TEST_CHROMIUM) running the
// browser build of the firebase web SDK, bundled from app.ts and served from its own origin, so every Firestore call
// is a cross-origin WebChannel or XHR request, as in a deployed web app.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";

export function findChromium(): string | null {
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

let bundle: Promise<string> | null = null;
function buildBundle(): Promise<string> {
  return (bundle ??= (async () => {
    const r = await Bun.build({ entrypoints: [join(import.meta.dir, "app.ts")], target: "browser", format: "esm", minify: false });
    if (!r.success) throw new Error("browser bundle failed: " + r.logs.map(String).join("\n"));
    return await r.outputs[0].text();
  })());
}

export interface BrowserEnv {
  browser: Browser;
  context: BrowserContext;
  origin: string;
  /** A fresh page with the app loaded (same origin, so IndexedDB persistence is shared across pages). */
  page(): Promise<Page>;
  close(): Promise<void>;
}

export async function startBrowser(executablePath: string): Promise<BrowserEnv> {
  const js = await buildBundle();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/app.js") return new Response(js, { headers: { "content-type": "text/javascript" } });
      return new Response(`<!doctype html><meta charset="utf-8"><title>wire</title><script type="module" src="/app.js"></script>`, { headers: { "content-type": "text/html" } });
    },
  });
  const browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext();
  const origin = `http://127.0.0.1:${server.port}`;
  return {
    browser,
    context,
    origin,
    async page() {
      const page = await context.newPage();
      page.on("pageerror", (e) => console.error("[browser pageerror]", e));
      if (process.env.WIRE_BROWSER_LOG) page.on("console", (m) => console.log("[browser]", m.text()));
      await page.goto(origin + "/");
      await page.waitForFunction(() => (globalThis as any).wireReady === true);
      return page;
    },
    async close() {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
      server.stop(true);
    },
  };
}
