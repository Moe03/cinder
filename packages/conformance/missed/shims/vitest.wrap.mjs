// Harness shim: the suite's own vitest config ($CINDER_SUITE_CONFIG, imported unchanged) plus what a browser test
// page cannot read from the shell:
//  - $CINDER_BROWSER_DEFAULTS: the value of the page's __FIREBASE_DEFAULTS__ (the SDK's documented way to name
//    emulator hosts; in Node the same variable is read from the environment, in a page from a global).
//  - $CINDER_BROWSER_ENV: variables the suite reads from process.env, which a page does not have.
//  - $CINDER_FRONT_PORT: Chromium resolves Google's API hosts to the local front door (google-front.mjs) and accepts
//    its throwaway certificate; every other name keeps failing (guard.sb).
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { join } from "node:path";
const config = (await import(pathToFileURL(process.env.CINDER_SUITE_CONFIG).href)).default;
const defaults = process.env.CINDER_BROWSER_DEFAULTS ?? "undefined";
const pageEnv = process.env.CINDER_BROWSER_ENV ?? "{}";
const front = process.env.CINDER_FRONT_PORT;
for (const p of config.test.projects) {
  if (p.test.name !== "browser") continue;
  p.define = { ...(p.define ?? {}), __CINDER_FIREBASE_DEFAULTS__: defaults, __CINDER_PAGE_ENV__: pageEnv };
  p.test.setupFiles = [join(import.meta.dirname, "browser-defaults.js"), ...[p.test.setupFiles ?? []].flat()];
  p.server = { ...(p.server ?? {}), fs: { ...(p.server?.fs ?? {}), strict: false } };
  if (front) {
    const { playwright } = await import(pathToFileURL(createRequire(process.env.CINDER_SUITE_CONFIG).resolve("@vitest/browser-playwright")).href);
    const rules = `MAP *.googleapis.com:443 127.0.0.1:${front}`;
    p.test.browser.provider = playwright({ launchOptions: { args: [`--host-resolver-rules=${rules}`, "--ignore-certificate-errors", "--disk-cache-size=1"] } });
  }
}
export default config;
