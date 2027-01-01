// Bun resolver for the firebase switch:
//
//   bun --preload @cinderdb/switch/bun-preload src/main.ts
//   (or bunfig.toml: preload = ["@cinderdb/switch/bun-preload"])
//
// Maps, for every importer:
//   firebase-admin, firebase-admin/app, firebase-admin/firestore, firebase-admin/auth -> the switch entries
//   firebase-admin-real*                                                              -> the real package
// Every other firebase-admin subpath (storage, messaging, ...) is left alone.
//
// Bun 1.4 does not call runtime onResolve plugins for bare package specifiers, so this works one level
// lower, in two parts:
//   1. require(): Module._resolveFilename is wrapped (Bun honours it for CommonJS require).
//   2. import / import(): a Bun.plugin onLoad replaces the files those specifiers resolve to
//      (firebase-admin/lib/index.js and lib/esm/{app,firestore,auth}/index.js) with a re-export of the
//      switch entry. The switch reaches the real SDK through other files (lib/default-namespace.js and
//      the CommonJS lib/{app,firestore,auth}/index.js, see ../real/tsconfig.json), which are untouched.
// Set CINDER_SWITCH_DISABLE=1 to load this file without effect (instant rollback to plain firebase-admin).

import * as path from "node:path";

const SWITCH_DIR = path.resolve(import.meta.dir, "..");
const ENTRY: Record<string, string> = {
  "firebase-admin": path.join(SWITCH_DIR, "index.ts"),
  "firebase-admin/app": path.join(SWITCH_DIR, "app.ts"),
  "firebase-admin/firestore": path.join(SWITCH_DIR, "firestore.ts"),
  "firebase-admin/auth": path.join(SWITCH_DIR, "auth.ts"),
};
// Real files for firebase-admin-real*, relative to the firebase-admin package folder.
const REAL_FILE: Record<string, string> = {
  "firebase-admin-real": "lib/default-namespace.js",
  "firebase-admin-real/app": "lib/app/index.js",
  "firebase-admin-real/firestore": "lib/firestore/index.js",
  "firebase-admin-real/auth": "lib/auth/index.js",
};

declare global {
  // eslint-disable-next-line no-var
  var __cinderSwitchBunPreload: boolean | undefined;
}

function install(): void {
  if (process.env.CINDER_SWITCH_DISABLE === "1" || globalThis.__cinderSwitchBunPreload) return;
  globalThis.__cinderSwitchBunPreload = true;

  // ---- 1. CommonJS require() ----
  const Module: any = require("node:module");
  const orig = Module._resolveFilename;
  Module._resolveFilename = function (this: unknown, request: string, parent: any, ...rest: any[]) {
    if (typeof request === "string") {
      const entry = ENTRY[request];
      if (entry) return entry;
      const real = REAL_FILE[request];
      if (real) {
        const pkgJson = orig.call(this, "firebase-admin/package.json", parent, ...rest);
        return path.join(path.dirname(pkgJson), real);
      }
    }
    return orig.call(this, request, parent, ...rest);
  };

  // ---- 2. ESM import / import() ----
  const ESM_TARGET: Array<[RegExp, string]> = [
    [/[\\/]firebase-admin[\\/]lib[\\/]index\.js$/, ENTRY["firebase-admin"]],
    [/[\\/]firebase-admin[\\/]lib[\\/]esm[\\/]app[\\/]index\.js$/, ENTRY["firebase-admin/app"]],
    [/[\\/]firebase-admin[\\/]lib[\\/]esm[\\/]firestore[\\/]index\.js$/, ENTRY["firebase-admin/firestore"]],
    [/[\\/]firebase-admin[\\/]lib[\\/]esm[\\/]auth[\\/]index\.js$/, ENTRY["firebase-admin/auth"]],
  ];
  Bun.plugin({
    name: "cinder-switch",
    setup(build) {
      build.onLoad({ filter: /[\\/]firebase-admin[\\/]lib[\\/](index\.js|esm[\\/](app|firestore|auth)[\\/]index\.js)$/ }, (args) => {
        const hit = ESM_TARGET.find(([re]) => re.test(args.path))!;
        const target = JSON.stringify(hit[1]);
        // Only the root package has a default export (the namespace); the ESM subpath files have none.
        const isRoot = hit[1] === ENTRY["firebase-admin"];
        return { contents: `export * from ${target};\n${isRoot ? `export { default } from ${target};\n` : ""}`, loader: "ts" };
      });
    },
  });
}

install();
