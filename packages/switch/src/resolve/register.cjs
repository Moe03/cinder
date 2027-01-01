// Node / ts-node / tsx resolver for the firebase switch. Preload it:
//
//   node -r ts-node/register -r @cinderdb/switch/register src/main.ts
//   node --require @cinderdb/switch/register dist/main.js
//   NODE_OPTIONS="--require /abs/path/register.cjs"
//
// It maps, for every importer:
//   firebase-admin, firebase-admin/app, firebase-admin/firestore, firebase-admin/auth  -> the switch entry files
//   firebase-admin-real, firebase-admin-real/<sub>                                     -> the real package
// Other firebase-admin subpaths (storage, messaging, ...) are left alone.
//
// CommonJS require() is covered on every Node version (Module._resolveFilename). ESM import() is
// covered through module.registerHooks when the Node version has it (22.15+ / 23.5+).
// Set CINDER_SWITCH_DISABLE=1 to load this file without effect (instant rollback).

"use strict";
const Module = require("node:module");
const path = require("node:path");
const fs = require("node:fs");

const SWITCH_DIR = path.resolve(__dirname, "..");
const ENTRIES = {
  "firebase-admin": "index.ts",
  "firebase-admin/app": "app.ts",
  "firebase-admin/firestore": "firestore.ts",
  "firebase-admin/auth": "auth.ts",
};

// Compiled output of the package build (package.json "build"): <package>/dist/<name>.js.
const DIST_DIR = path.resolve(SWITCH_DIR, "..", "dist");

/** A TypeScript loader (ts-node, tsx, Bun) is active, so the .ts sources can be required. */
function canLoadTs() {
  return typeof process.versions.bun === "string" || !!(require.extensions && require.extensions[".ts"]);
}

function entryFile(name) {
  const ts = path.join(SWITCH_DIR, name);
  const dist = path.join(DIST_DIR, name.replace(/\.ts$/, ".js"));
  if (fs.existsSync(ts) && canLoadTs()) return ts;
  if (fs.existsSync(dist)) return dist;
  // Compiled deployments with tsc output next to the sources.
  const js = ts.replace(/\.ts$/, ".js");
  return fs.existsSync(js) ? js : ts;
}

/** firebase-admin-real/<sub> -> firebase-admin/<sub>, otherwise null. */
function realRequest(request) {
  if (request === "firebase-admin-real") return "firebase-admin";
  if (request.startsWith("firebase-admin-real/")) return "firebase-admin/" + request.slice("firebase-admin-real/".length);
  return null;
}

function install() {
  if (process.env.CINDER_SWITCH_DISABLE === "1") return;
  if (global.__cinderSwitchRegistered) return;
  global.__cinderSwitchRegistered = true;

  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (typeof request === "string") {
      if (Object.prototype.hasOwnProperty.call(ENTRIES, request)) return entryFile(ENTRIES[request]);
      const real = realRequest(request);
      if (real) return origResolve.call(this, real, parent, isMain, options);
    }
    return origResolve.call(this, request, parent, isMain, options);
  };

  if (typeof Module.registerHooks === "function") {
    const { pathToFileURL } = require("node:url");
    Module.registerHooks({
      resolve(specifier, context, nextResolve) {
        if (Object.prototype.hasOwnProperty.call(ENTRIES, specifier)) {
          return { url: pathToFileURL(entryFile(ENTRIES[specifier])).href, shortCircuit: true };
        }
        const real = realRequest(specifier);
        if (real) return nextResolve(real, context);
        return nextResolve(specifier, context);
      },
    });
  }
}

install();
module.exports = { SWITCH_DIR, ENTRIES, entryFile };
