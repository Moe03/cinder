// Parity helpers: run the same v8 scenario on cinder (@cinderdb/compat on a local stack) and on the Firebase
// emulators (the real firebase/compat SDK), and compare what each observes.
//
// When the emulators run, the live Firebase result is the reference and must equal the golden file under
// test/golden/ (CINDER_UPDATE_GOLDEN=1 rewrites it). Without the emulators, cinder is compared against the golden
// file, so the parity check still runs on a machine with only Postgres.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import realFirebase from "firebase/compat/app";
import "firebase/compat/auth";
import "firebase/compat/firestore";
import "firebase/compat/storage";
import cinderFirebase from "../src/index";
import { EMULATORS, PROJECT_ID } from "./emulator/emulators";
import type { Stack } from "./stack";

export type Entry = [string, ...unknown[]];

export interface Side {
  name: "cinder" | "firebase";
  /** The `firebase` namespace of this side. */
  fb: any;
  app: any;
  db: any;
  auth: any;
  storage: any;
  close(): Promise<void>;
}

let seq = 0;

/** Opens an app on one side, signed in as a fresh email/password user. */
export async function openSide(name: Side["name"], stack: Stack | undefined, run: string): Promise<Side> {
  const fb: any = name === "cinder" ? cinderFirebase : realFirebase;
  const config =
    name === "cinder"
      ? stack!.config
      : { apiKey: "synthetic-api-key", projectId: PROJECT_ID, storageBucket: `${PROJECT_ID}.appspot.com`, appId: "1:000000000000:web:000000000000" };
  const app = fb.initializeApp(config, `${run}-${name}-${++seq}`);
  const auth = app.auth();
  const db = app.firestore();
  const storage = app.storage();
  if (name === "firebase") {
    auth.useEmulator(EMULATORS.auth);
    db.useEmulator(...EMULATORS.firestore);
    storage.useEmulator(...EMULATORS.storage);
  }
  await auth.createUserWithEmailAndPassword(`${run}-${seq}@example.com`, "parity-password-123");
  return {
    name,
    fb,
    app,
    db,
    auth,
    storage,
    async close() {
      await auth.signOut().catch(() => {});
      await app.delete().catch(() => {});
    },
  };
}

/** Error code of a call that may throw synchronously or reject. */
export async function codeOf(fn: () => unknown): Promise<string> {
  try {
    await fn();
    return "ok";
  } catch (e: any) {
    return e?.code ?? `${e?.name}: ${e?.message}`;
  }
}

/** Plain, comparable form of Firestore values of either SDK. */
export function plain(fb: any, v: any): any {
  if (v instanceof fb.firestore.Timestamp) return { ts: [v.seconds, v.nanoseconds] };
  if (v instanceof fb.firestore.GeoPoint) return { geo: [v.latitude, v.longitude] };
  if (v instanceof fb.firestore.DocumentReference) return { ref: v.path };
  if (v instanceof fb.firestore.Blob) return { blob: v.toBase64() };
  if (Array.isArray(v)) return v.map((x) => plain(fb, x));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) out[k] = plain(fb, v[k]);
    return out;
  }
  return v;
}

export async function until(cond: () => boolean, label: string, ms = 8000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Replaces the run prefix so logs of different runs compare equal. */
export function normalize(log: unknown, run: string): unknown {
  return JSON.parse(JSON.stringify(log).replaceAll(run, "RUN"));
}

const goldenDir = join(import.meta.dir, "golden");

export function readGolden(name: string): Record<string, unknown> | null {
  const f = join(goldenDir, `${name}.json`);
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
}

export function writeGolden(name: string, data: Record<string, unknown>): void {
  mkdirSync(goldenDir, { recursive: true });
  const sorted = Object.fromEntries(Object.keys(data).sort().map((k) => [k, data[k]]));
  writeFileSync(join(goldenDir, `${name}.json`), JSON.stringify(sorted, null, 2) + "\n");
}

export const updateGolden = process.env.CINDER_UPDATE_GOLDEN === "1";

/** Line-by-line differences of two logs, skipping steps whose key is in `known`. */
export function diffLogs(a: unknown, b: unknown, known: Record<string, string> = {}): string[] {
  const x = Array.isArray(a) ? a : [];
  const y = Array.isArray(b) ? b : [];
  const out: string[] = [];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = JSON.stringify(x[i]);
    const q = JSON.stringify(y[i]);
    const key = Array.isArray(x[i]) ? (x[i] as unknown[])[0] : undefined;
    if (p === q) continue;
    if (typeof key === "string" && known[key] && Array.isArray(y[i]) && (y[i] as unknown[])[0] === key) continue;
    out.push(`cinder   ${p}\nfirebase ${q}`);
  }
  return out;
}
