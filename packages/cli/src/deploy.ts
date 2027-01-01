// cinder deploy: `firebase deploy --only firestore:rules,firestore:indexes,storage` for Cinder. It reads the same
// firebase.json, firestore.rules, firestore.indexes.json and storage.rules, unchanged.
//
//   firestore:indexes   firestore.indexes.json -> the docstore_ix_* Postgres indexes of CINDER_DATABASE_URL
//                       (@cinderdb/core ensureDocstoreIndexes: builds what is missing, CONCURRENTLY, idempotent)
//   firestore:rules     firestore.rules -> the Firestore rules of a running Cinder dev stack (cinder emulators:start),
//                       through its emulator rules endpoint (FIRESTORE_EMULATOR_HOST or --firestore-host)
//   storage             storage.rules -> the storage rules of that stack (FIREBASE_STORAGE_EMULATOR_HOST or
//                       --storage-host)
//   firestore           firestore:rules and firestore:indexes
//
// Like firebase deploy, every selected file is compiled first and nothing is applied when one fails. Rules that
// compile in Firebase but use something Cinder cannot enforce fail too (checkRules errors), so a deploy never
// leaves rules running that mean something else. A production Cinder server takes its rules from its own config;
// `cinder deploy --dry-run` checks them for it.

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export const DEPLOY_USAGE = `usage: cinder deploy [--only firestore:rules,firestore:indexes,storage] [options]

  --only a,b             targets: firestore, firestore:rules, firestore:indexes, storage (default: all in firebase.json)
  --project ID           project id (default: .firebaserc "default", GCLOUD_PROJECT, else demo-cinder)
  --config FILE          firebase.json (default ./firebase.json)
  --dry-run              compile and plan only; change nothing
  --firestore-host H:P   Cinder dev stack Firestore port (default FIRESTORE_EMULATOR_HOST)
  --storage-host H:P     Cinder dev stack Storage port (default FIREBASE_STORAGE_EMULATOR_HOST)
  --schema NAME          Postgres schema of the documents (default public)

Env: CINDER_DATABASE_URL (firestore:indexes).
`;

type Target = "firestore:rules" | "firestore:indexes" | "storage";

export interface DeployOptions {
  configFile: string;
  only?: string[];
  projectId?: string;
  dryRun?: boolean;
  firestoreHost?: string;
  storageHost?: string;
  databaseUrl?: string;
  schema?: string;
  out?: (line: string) => void;
}

export class DeployError extends Error {}

function projectOf(dir: string): string {
  const rc = join(dir, ".firebaserc");
  if (existsSync(rc)) {
    try {
      const p = JSON.parse(readFileSync(rc, "utf8"))?.projects?.default;
      if (typeof p === "string" && p) return p;
    } catch {}
  }
  return process.env.GCLOUD_PROJECT || process.env.CINDER_PROJECT_ID || "demo-cinder";
}

/** --only values to targets, as firebase deploy reads them. */
export function parseTargets(only: string[] | undefined, cfg: any): Target[] {
  const all: Target[] = [];
  if (cfg.firestore?.rules) all.push("firestore:rules");
  if (cfg.firestore?.indexes) all.push("firestore:indexes");
  if (cfg.storage) all.push("storage");
  if (!only) return all;
  const out = new Set<Target>();
  for (const t of only) {
    if (t === "firestore") {
      if (!cfg.firestore) throw new DeployError('firebase.json has no "firestore" block');
      if (cfg.firestore.rules) out.add("firestore:rules");
      if (cfg.firestore.indexes) out.add("firestore:indexes");
    } else if (t === "firestore:rules" || t === "firestore:indexes") {
      const key = t.split(":")[1]!;
      if (!cfg.firestore?.[key]) throw new DeployError(`firebase.json has no "firestore.${key}" for ${t}`);
      out.add(t);
    } else if (t === "storage" || t === "storage:rules") {
      if (!cfg.storage) throw new DeployError('firebase.json has no "storage" block');
      out.add("storage");
    } else throw new DeployError(`cinder deploy: unsupported target "${t}" (firestore, firestore:rules, firestore:indexes, storage)`);
  }
  return [...out];
}

export async function deploy(o: DeployOptions): Promise<{ targets: Target[]; applied: string[] }> {
  const out = o.out ?? ((l: string) => process.stdout.write(l + "\n"));
  const file = resolve(o.configFile);
  if (!existsSync(file)) throw new DeployError(`cinder deploy: ${o.configFile} not found`);
  const dir = dirname(file);
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  if (Array.isArray(cfg.firestore)) throw new DeployError("cinder deploy: several Firestore databases in firebase.json are not supported");
  const projectId = o.projectId ?? projectOf(dir);
  const targets = parseTargets(o.only, cfg);
  if (!targets.length) throw new DeployError("cinder deploy: nothing to deploy (no firestore or storage block in firebase.json)");
  const read = (f: string) => {
    const p = isAbsolute(f) ? f : join(dir, f);
    if (!existsSync(p)) throw new DeployError(`cinder deploy: ${f} not found`);
    return readFileSync(p, "utf8");
  };
  out(`=== Deploying to '${projectId}'...`);

  // 1. Compile everything first.
  const { checkRules, formatProblems } = await import("@cinderdb/rules");
  const compileRules = (name: string, source: string, service: "firestore" | "storage") => {
    const r = checkRules(source);
    if (r.problems.length) out(formatProblems(name, r));
    if (!r.ok) throw new DeployError(`cinder deploy: ${name} has errors; nothing was deployed`);
    if (r.service && r.service !== service) throw new DeployError(`cinder deploy: ${name} is a ${r.service} rules file, not ${service}`);
    out(`+  ${service === "firestore" ? "cloud.firestore" : "firebase.storage"}: rules file ${name} compiled successfully`);
  };
  let firestoreRules: string | undefined;
  let storageRules: Array<{ bucket?: string; name: string; content: string }> = [];
  let indexes: any;
  if (targets.includes("firestore:rules")) {
    firestoreRules = read(cfg.firestore.rules);
    compileRules(cfg.firestore.rules, firestoreRules, "firestore");
  }
  if (targets.includes("storage")) {
    const list = Array.isArray(cfg.storage) ? cfg.storage : [cfg.storage];
    for (const s of list) {
      if (!s?.rules) throw new DeployError('cinder deploy: every "storage" entry needs "rules"');
      const content = read(s.rules);
      compileRules(s.rules, content, "storage");
      storageRules.push({ bucket: s.bucket ?? s.target, name: s.rules, content });
    }
  }
  const { planDocstoreIndexes, ensureDocstoreIndexes } = await import("@cinderdb/core");
  if (targets.includes("firestore:indexes")) {
    const src = read(cfg.firestore.indexes);
    try {
      indexes = JSON.parse(src);
    } catch (e) {
      throw new DeployError(`cinder deploy: ${cfg.firestore.indexes} is not valid JSON (${(e as Error).message})`);
    }
    try {
      const plan = planDocstoreIndexes(indexes, { schema: o.schema ?? "public" });
      out(`+  firestore: ${cfg.firestore.indexes} planned as ${plan.created.length} Postgres indexes`);
    } catch (e) {
      throw new DeployError(`cinder deploy: ${cfg.firestore.indexes}: ${(e as Error).message}`);
    }
  }

  // 2. Where each part goes; refuse before applying anything when a destination is missing.
  const firestoreHost = o.firestoreHost ?? process.env.FIRESTORE_EMULATOR_HOST;
  const storageHost = o.storageHost ?? process.env.FIREBASE_STORAGE_EMULATOR_HOST;
  const databaseUrl = o.databaseUrl ?? process.env.CINDER_DATABASE_URL;
  if (!o.dryRun) {
    if (firestoreRules !== undefined && !firestoreHost)
      throw new DeployError("cinder deploy: firestore:rules needs a running Cinder dev stack (FIRESTORE_EMULATOR_HOST or --firestore-host); a Cinder server takes its rules from its config");
    if (storageRules.length && !storageHost)
      throw new DeployError("cinder deploy: storage needs a running Cinder dev stack (FIREBASE_STORAGE_EMULATOR_HOST or --storage-host); a Cinder server takes its rules from its config");
    if (indexes && !databaseUrl) throw new DeployError("cinder deploy: firestore:indexes needs CINDER_DATABASE_URL");
  }
  if (o.dryRun) {
    out("+  Dry run complete; nothing was deployed.");
    return { targets, applied: [] };
  }

  // 3. Apply.
  const applied: string[] = [];
  const put = async (url: string, body: unknown, what: string) => {
    let r: Response;
    try {
      r = await fetch(url, { method: "PUT", headers: { "content-type": "application/json", authorization: "Bearer owner" }, body: JSON.stringify(body) });
    } catch (e) {
      throw new DeployError(`cinder deploy: ${what}: cannot reach ${url} (${(e as Error).message})`);
    }
    if (!r.ok) {
      const text = await r.text();
      let msg = text;
      try {
        const j = JSON.parse(text);
        msg = j?.error?.message ?? j?.message ?? text;
      } catch {}
      throw new DeployError(`cinder deploy: ${what} was refused (${r.status}): ${msg}`);
    }
  };
  if (firestoreRules !== undefined) {
    await put(`http://${firestoreHost}/emulator/v1/projects/${encodeURIComponent(projectId)}:securityRules`, { rules: { files: [{ name: cfg.firestore.rules, content: firestoreRules }] } }, "firestore:rules");
    out("+  firestore: released rules " + cfg.firestore.rules + " to cloud.firestore");
    applied.push("firestore:rules");
  }
  if (storageRules.length) {
    const multi = storageRules.some((s) => s.bucket);
    const files = storageRules.map((s) => (multi ? { name: s.name, content: s.content, resource: s.bucket } : { name: s.name, content: s.content }));
    await put(`http://${storageHost}/internal/setRules`, { rules: { files } }, "storage");
    out("+  storage: released rules " + storageRules.map((s) => s.name).join(", ") + " to firebase.storage");
    applied.push("storage");
  }
  if (indexes) {
    const pg = (await import("pg")).default;
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
    pool.on("error", () => {});
    try {
      const r = await ensureDocstoreIndexes(pool, indexes, { schema: o.schema ?? "public", log: (m) => out(`i  firestore: ${m}`) });
      if (r.failed.length) throw new DeployError(`cinder deploy: ${r.failed.length} index(es) failed to build: ${r.failed.map((f) => `${f.name} (${f.error})`).join("; ")}`);
      out(`+  firestore: deployed indexes in ${cfg.firestore.indexes} (${r.built.length} built, ${r.existing.length} already present)`);
      if (r.unplanned.length) out(`!  firestore: ${r.unplanned.length} index(es) in the database are not in ${cfg.firestore.indexes} and were kept: ${r.unplanned.join(", ")}`);
    } finally {
      await pool.end();
    }
    applied.push("firestore:indexes");
  }
  out("+  Deploy complete!");
  return { targets, applied };
}

/** `cinder deploy ...`; returns the exit code. */
export async function runDeployCommand(args: string[]): Promise<number> {
  const o: DeployOptions = { configFile: "firebase.json" };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const val = () => {
      const v = args[++i];
      if (v === undefined) throw new DeployError(`${a} needs a value`);
      return v;
    };
    try {
      if (a === "--only") o.only = val().split(",").map((s) => s.trim()).filter(Boolean);
      else if (a === "--project" || a === "-P") o.projectId = val();
      else if (a === "--config" || a === "-c") o.configFile = val();
      else if (a === "--dry-run") o.dryRun = true;
      else if (a === "--firestore-host") o.firestoreHost = val();
      else if (a === "--storage-host") o.storageHost = val();
      else if (a === "--schema") o.schema = val();
      else if (a === "-h" || a === "--help") {
        process.stdout.write(DEPLOY_USAGE);
        return 0;
      } else {
        process.stderr.write(`unknown option ${a}\n${DEPLOY_USAGE}`);
        return 64;
      }
    } catch (e) {
      process.stderr.write(`${(e as Error).message}\n`);
      return 64;
    }
  }
  try {
    await deploy(o);
    return 0;
  } catch (e) {
    process.stderr.write(`${e instanceof DeployError ? e.message : (e as Error).stack ?? String(e)}\n`);
    return 1;
  }
}
