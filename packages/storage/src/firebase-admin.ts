/**
 * Route the firebase-admin SDK's own storage entry points (`app.storage()`, `admin.storage()`, and `getStorage()` /
 * `getDownloadURL()` from "firebase-admin/storage") to cinder, without touching the call sites.
 *
 * They all end in `require("firebase-admin/storage").getStorage`, a plain writable CommonJS export, so it is swapped
 * in the module object. Run it once at startup, after configureStorage(), before the first storage call.
 */
import { createRequire } from "node:module";
import { getDownloadURL, getStorage, type File, type Storage } from "./admin.js";

const INSTALLED = Symbol.for("cinder.firebase-admin-storage");

/**
 * Returns false when firebase-admin/storage cannot be loaded or patched (storage then stays on Google; log it).
 * Idempotent. `storage` defaults to the configured `getStorage()`.
 */
export function installForFirebaseAdmin(opts: { storage?: Storage; require?: (id: string) => any } = {}): boolean {
  const req = opts.require ?? createRequire(import.meta.url);
  let mod: any;
  try {
    mod = req("firebase-admin/storage");
  } catch {
    return false;
  }
  if (mod[INSTALLED]) return true;
  try {
    mod.getStorage = (_app?: unknown) => opts.storage ?? getStorage();
    mod.getDownloadURL = (file: File) => getDownloadURL(file);
    Object.defineProperty(mod, INSTALLED, { value: true });
  } catch {
    return false;
  }
  return mod[INSTALLED] === true;
}
