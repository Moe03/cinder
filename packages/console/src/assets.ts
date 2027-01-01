// Static files of the console's single-page app: ui-dist/ (built by `bun scripts/build-ui.ts`, shipped in the
// package). When ui-dist/ is missing and the process runs on Bun (a source checkout), the app is bundled in memory
// on first request instead, so `cinder serve` from a clone works without a build step.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const UI_DIST = join(PKG_ROOT, "ui-dist");
export const UI_ENTRY = join(PKG_ROOT, "ui", "main.tsx");

interface Bundle {
  js: string;
  css: string;
  version: string;
}

let bundle: Promise<Bundle> | null = null;

/** Bundles the UI with Bun.build (production settings: minified, NODE_ENV=production). */
export async function buildUi(): Promise<Bundle> {
  const B = (globalThis as any).Bun;
  if (!B) throw new Error("cinder console: ui-dist/ is missing; run `bun run build` in @cinderdb/console");
  const r = await B.build({
    entrypoints: [UI_ENTRY],
    target: "browser",
    format: "esm",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!r.success) throw new AggregateError(r.logs, "cinder console: UI build failed");
  let js = "";
  let css = "";
  for (const o of r.outputs) {
    if (o.path.endsWith(".css")) css += await o.text();
    else if (o.kind === "entry-point") js = await o.text();
  }
  return { js, css, version: hash(js + css) };
}

function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h.toString(36);
}

function load(): Promise<Bundle> {
  if (!bundle) {
    bundle = (async () => {
      const js = join(UI_DIST, "app.js");
      if (existsSync(js)) {
        const jsText = readFileSync(js, "utf8");
        const cssPath = join(UI_DIST, "app.css");
        const css = existsSync(cssPath) ? readFileSync(cssPath, "utf8") : "";
        return { js: jsText, css, version: hash(jsText + css) };
      }
      return buildUi();
    })();
    bundle.catch(() => (bundle = null));
  }
  return bundle;
}

const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#1f1d1a"/><path d="M16 6c3 4.2 7 7.4 7 12.4A7 7 0 0 1 9 18.4c0-2.6 1.2-4.6 2.8-6.4.3 2 1.3 3.4 2.9 4.1C14.3 12.6 14.6 9.3 16 6Z" fill="#ff6a3d"/></svg>`;

function page(base: string, v: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>Cinder console</title>
<link rel="icon" href="${base}/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="${base}/assets/app.css?v=${v}">
</head>
<body>
<div id="root" data-base="${base}"></div>
<script type="module" src="${base}/assets/app.js?v=${v}"></script>
</body>
</html>`;
}

export function uiAssets(base: string) {
  return async (sub: string, security: Record<string, string>): Promise<Response> => {
    if (sub === "/favicon.svg") return new Response(FAVICON, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400", ...security } });
    let b: Bundle;
    try {
      b = await load();
    } catch (e) {
      return new Response(String((e as Error).message), { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (sub === "/assets/app.js") return new Response(b.js, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=31536000, immutable", ...security } });
    if (sub === "/assets/app.css") return new Response(b.css, { headers: { "content-type": "text/css; charset=utf-8", "cache-control": "public, max-age=31536000, immutable", ...security } });
    if (sub.startsWith("/assets/")) return new Response("not found", { status: 404, headers: security });
    // Every other path is the app (it routes on the hash).
    return new Response(page(base, b.version), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...security } });
  };
}
