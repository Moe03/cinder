// Preloaded (bun --preload) into firebase-functions' own specs: their imports of the SDK's public modules
// (../../src/v2/providers/https and so on) load Cinder's module of the same name. Modules Cinder has no counterpart
// for (runtime/manifest, common/*) stay the SDK's own.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const SDK = process.env.CINDER_FF_DIR!;
const OWN = resolve(import.meta.dir, "..", "..", "..", "functions", "src");
function cinder(file: string): string | null {
  const rel = file.slice(join(SDK, "src").length + 1).replace(/\.ts$|\/index$/g, "");
  const to = { v1: "v1/index", v2: "v2/index", params: "params", logger: "logger", "v2/options": "v2/options", "v2/core": "v2/core" }[rel] ?? rel.replace(/^(v[12])\/providers\//, "$1/");
  const own = join(OWN, `${to}.ts`);
  return /^(v[12]($|\/(providers\/|options$|core$))|params$|logger$)/.test(rel) && existsSync(own) ? own : null;
}
Bun.plugin({
  name: "cinder-functions-sdk",
  setup(b) {
    b.onLoad({ filter: new RegExp(`^${SDK.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}/spec/.*\\.ts$`) }, ({ path }) => ({
      loader: "ts",
      contents: readFileSync(path, "utf8").replace(/(\bfrom\s+)"(\.[^"]+)"/g, (all, lead, spec) => {
        const own = cinder(resolve(dirname(path), spec));
        return own ? `${lead}"${own}"` : all;
      }),
    }));
  },
});
