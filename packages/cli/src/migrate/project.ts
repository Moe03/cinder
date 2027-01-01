// What a Firebase project folder holds: firebase.json, .firebaserc, the rules and index files it names, the
// functions source and the emulator ports. Read once by `init`; later steps read the paths from cinder.migrate.json.

import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export interface DetectedProject {
  root: string;
  firebaseJson?: string;
  project?: string;
  /** Where the project id came from. */
  projectFrom?: string;
  database?: string;
  firestoreRules?: string;
  firestoreIndexes?: string;
  storageRules?: string;
  functions?: string;
  emulators: { firestore?: string; auth?: string; storage?: string };
  notes: string[];
}

function readJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`);
  }
}

const first = <T>(v: T | T[] | undefined): T | undefined => (Array.isArray(v) ? v[0] : v);

export function detectProject(rootDir: string): DetectedProject {
  const root = resolve(rootDir);
  const out: DetectedProject = { root, emulators: {}, notes: [] };
  const rel = (p: string) => relative(root, resolve(root, p)) || ".";
  const fj = join(root, "firebase.json");
  if (existsSync(fj)) {
    out.firebaseJson = "firebase.json";
    const j = readJson(fj);
    const fs = j.firestore;
    if (Array.isArray(fs) && fs.length > 1) {
      out.notes.push(`firebase.json lists ${fs.length} Firestore databases; this migration covers ${first(fs)?.database ?? "(default)"} (run one migration per database)`);
    }
    const f = first(fs);
    if (f?.database) out.database = f.database;
    if (f?.rules && existsSync(join(root, f.rules))) out.firestoreRules = rel(f.rules);
    if (f?.indexes && existsSync(join(root, f.indexes))) out.firestoreIndexes = rel(f.indexes);
    const st = first(j.storage);
    if (Array.isArray(j.storage) && j.storage.length > 1) out.notes.push(`firebase.json lists ${j.storage.length} storage targets; add every bucket to storage.buckets in cinder.migrate.json`);
    if (st?.rules && existsSync(join(root, st.rules))) out.storageRules = rel(st.rules);
    const fn = first(j.functions);
    const fnSrc = fn?.source ?? (j.functions ? "functions" : undefined);
    if (fnSrc && existsSync(join(root, fnSrc))) out.functions = rel(fnSrc);
    const emu = j.emulators ?? {};
    const host = (e: any, defPort: number) => (e ? `${e.host && e.host !== "localhost" && e.host !== "0.0.0.0" ? e.host : "127.0.0.1"}:${e.port ?? defPort}` : undefined);
    out.emulators = { firestore: host(emu.firestore, 8080), auth: host(emu.auth, 9099), storage: host(emu.storage, 9199) };
  }
  // Files at their conventional names, when firebase.json does not name them.
  for (const [k, name] of [["firestoreRules", "firestore.rules"], ["firestoreIndexes", "firestore.indexes.json"], ["storageRules", "storage.rules"]] as const) {
    if (!out[k] && existsSync(join(root, name))) out[k] = name;
  }
  if (!out.functions && existsSync(join(root, "functions"))) out.functions = "functions";
  const rc = join(root, ".firebaserc");
  if (existsSync(rc)) {
    const p = readJson(rc)?.projects?.default;
    if (typeof p === "string") {
      out.project = p;
      out.projectFrom = ".firebaserc";
    }
  }
  return out;
}
