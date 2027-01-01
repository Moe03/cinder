// Next.js alias map for the switch (turbopack `resolveAlias` and webpack `resolve.alias`).
// Aliases match the request string only, so the real SDK is reached through `firebase-admin-real*`.
//
//   const { switchAliases } = require("@cinderdb/switch/next");
//   const aliases = switchAliases(__dirname);
//   module.exports = {
//     turbopack: { resolveAlias: aliases.turbopack },
//     webpack(config, { isServer }) {
//       if (isServer) Object.assign((config.resolve.alias ||= {}), aliases.webpack);
//       return config;
//     },
//   };
//
// Only the server bundles may use it; firebase-admin never runs in the browser.
// The paths are computed from where this package and firebase-admin are installed, relative to projectRoot.

"use strict";
const path = require("node:path");

const SWITCH_DIR = path.resolve(__dirname, "..");

/** Folder of the firebase-admin package the app itself resolves (from projectRoot). */
function firebaseAdminDir(projectRoot) {
  if (process.env.CINDER_SWITCH_ADMIN_DIR) return path.resolve(process.env.CINDER_SWITCH_ADMIN_DIR);
  return path.dirname(require.resolve("firebase-admin/package.json", { paths: [projectRoot] }));
}

/** "./relative/path" from projectRoot, with forward slashes (turbopack wants project-relative paths). */
function rel(projectRoot, abs) {
  const r = path.relative(projectRoot, abs).split(path.sep).join("/");
  return r.startsWith(".") ? r : `./${r}`;
}

function switchAliases(projectRoot) {
  const adminDir = firebaseAdminDir(projectRoot);
  const sw = (f) => rel(projectRoot, path.join(SWITCH_DIR, f));
  const real = (f) => rel(projectRoot, path.join(adminDir, "lib", f));
  const turbopack = {
    "firebase-admin": sw("index.ts"),
    "firebase-admin/app": sw("app.ts"),
    "firebase-admin/firestore": sw("firestore.ts"),
    "firebase-admin/auth": sw("auth.ts"),
    "firebase-admin-real": real("index.js"),
    "firebase-admin-real/app": real("app/index.js"),
    "firebase-admin-real/firestore": real("firestore/index.js"),
    "firebase-admin-real/auth": real("auth/index.js"),
  };
  // webpack: absolute paths, `$` = exact match so firebase-admin/storage etc. stay untouched.
  const webpack = {};
  for (const [k, v] of Object.entries(turbopack)) webpack[`${k}$`] = path.resolve(projectRoot, v);
  return { turbopack, webpack };
}

module.exports = { switchAliases };
