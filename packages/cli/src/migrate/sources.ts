// Reading the source side: the Firestore emulator's export endpoint, users from the Auth emulator in the same JSON
// shape `firebase auth:export` writes, the project's password hash parameters in any of the shapes Google hands them
// out, and a Cloud Storage bucket (the Storage emulator in a rehearsal). Read-only, except the emulator export, which
// writes files into a local folder.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { FirebaseScryptParams } from "@cinderdb/auth/scrypt";
import type { FirebaseExportUser } from "@cinderdb/auth/import";
import type { SourceBucket } from "@cinderdb/storage/migrate";

/** POST /emulator/v1/projects/<p>:export into `dir`; returns the folder holding the export metadata file. */
export async function emulatorExport(host: string, project: string, database: string, dir: string): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const r = await fetch(`http://${host}/emulator/v1/projects/${project}:export`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ database: `projects/${project}/databases/${database}`, export_directory: dir }),
    signal: AbortSignal.timeout(300_000),
  });
  if (!r.ok) throw new Error(`Firestore emulator export failed: ${r.status} ${await r.text()}`);
  const found = findExportDir(dir);
  if (!found) throw new Error(`the emulator reported an export but ${dir} holds no *.overall_export_metadata file`);
  return found;
}

/** The folder under `dir` (or `dir` itself) that holds an `*.overall_export_metadata` file. */
export function findExportDir(dir: string, depth = 3): string | null {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return null;
  const names = readdirSync(dir);
  if (names.some((n) => n.endsWith(".overall_export_metadata"))) return dir;
  if (depth <= 0) return null;
  for (const n of names.sort()) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) {
      const f = findExportDir(p, depth - 1);
      if (f) return f;
    }
  }
  return null;
}

/** The raw user record of accounts:batchGet (Identity Toolkit v1), as the Auth emulator and Google return it. */
interface DownloadedUser extends FirebaseExportUser {
  lastLoginAt?: string;
  passwordUpdatedAt?: number;
  validSince?: string;
}

/**
 * Every user of the Auth emulator in the `firebase auth:export --format=json` shape (lastLoginAt becomes
 * lastSignedInAt, the field the importer reads). Pages of 1000.
 */
export async function exportEmulatorUsers(host: string, project: string): Promise<{ users: FirebaseExportUser[] }> {
  const users: FirebaseExportUser[] = [];
  let token: string | undefined;
  for (let page = 0; page < 100_000; page++) {
    const u = new URL(`http://${host}/identitytoolkit.googleapis.com/v1/projects/${project}/accounts:batchGet`);
    u.searchParams.set("maxResults", "1000");
    if (token) u.searchParams.set("nextPageToken", token);
    const r = await fetch(u, { headers: { authorization: "Bearer owner" }, signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`Auth emulator accounts:batchGet failed: ${r.status} ${await r.text()}`);
    const body = (await r.json()) as { users?: DownloadedUser[]; nextPageToken?: string };
    for (const x of body.users ?? []) users.push(toExportUser(x));
    token = body.nextPageToken;
    if (!token || !body.users?.length) break;
  }
  return { users };
}

function toExportUser(x: DownloadedUser): FirebaseExportUser {
  const { lastLoginAt, passwordUpdatedAt: _p, validSince: _v, ...rest } = x;
  const out: FirebaseExportUser = { ...rest };
  if (lastLoginAt !== undefined && out.lastSignedInAt === undefined) out.lastSignedInAt = lastLoginAt;
  return out;
}

export interface HashConfig extends FirebaseScryptParams {
  algorithm: string;
}

/**
 * Password hash parameters from any of: the Identity Toolkit admin v2 project config (`signIn.hashConfig`), a plain
 * JSON object (signerKey / base64_signer_key, saltSeparator, rounds, memCost / memoryCost / mem_cost), or the
 * Firebase console's text block (`hash_config { algorithm: SCRYPT, base64_signer_key: ..., ... }`).
 */
export function parseHashConfig(text: string, where = "hash config"): HashConfig {
  let o: Record<string, unknown> | null = null;
  try {
    const j = JSON.parse(text);
    o = j?.signIn?.hashConfig ?? j?.hashConfig ?? j;
  } catch {
    o = {};
    for (const m of text.matchAll(/([A-Za-z0-9_]+)\s*:\s*([^,\n}]+)/g)) o[m[1]] = m[2].trim().replace(/^"|"$/g, "");
  }
  const pick = (...keys: string[]) => {
    for (const k of keys) if (o && o[k] !== undefined && o[k] !== "") return o[k];
    return undefined;
  };
  const algorithm = String(pick("algorithm") ?? "SCRYPT").toUpperCase();
  const signerKey = pick("signerKey", "base64_signer_key", "signer_key");
  const saltSeparator = pick("saltSeparator", "base64_salt_separator", "salt_separator");
  const rounds = Number(pick("rounds") ?? NaN);
  const memCost = Number(pick("memCost", "memoryCost", "mem_cost") ?? NaN);
  const problems: string[] = [];
  if (algorithm !== "SCRYPT") problems.push(`algorithm ${algorithm}: only Firebase's SCRYPT hashes can be verified by Cinder`);
  if (typeof signerKey !== "string" || !signerKey) problems.push("signer key missing");
  if (typeof saltSeparator !== "string") problems.push("salt separator missing");
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 8) problems.push("rounds must be 1..8");
  if (!Number.isInteger(memCost) || memCost < 1 || memCost > 14) problems.push("memory cost must be 1..14");
  if (problems.length) throw new Error(`${where}: ${problems.join("; ")}`);
  return { algorithm, signerKey: signerKey as string, saltSeparator: saltSeparator as string, rounds, memCost };
}

export function readHashConfig(file: string): HashConfig {
  return parseHashConfig(readFileSync(file, "utf8"), file);
}

/** A fresh scrypt parameter set for a rehearsal whose emulator users have no real hashes. */
export function rehearsalHashConfig(): HashConfig {
  return { algorithm: "SCRYPT", signerKey: randomBytes(64).toString("base64"), saltSeparator: "Bw==", rounds: 8, memCost: 14 };
}

/**
 * The Auth emulator stores passwords set through it (sign-up, updateUser) as "fakeHash:salt=<s>:password=<p>".
 * Returns the password, so a rehearsal can give such users a real Firebase scrypt hash and test the same path a
 * production import takes.
 */
export function emulatorFakePassword(hash: string | undefined): string | null {
  const m = /^fakeHash:salt=[^:]*:password=([\s\S]*)$/.exec(hash ?? "");
  return m ? m[1] : null;
}

/** A Cloud Storage bucket through @google-cloud/storage: the Storage emulator (rehearsal) or the real one (live). */
export async function gcsBucket(name: string, o: { emulatorHost?: string; project: string }): Promise<SourceBucket> {
  const { Storage } = await import("@google-cloud/storage");
  const storage = o.emulatorHost
    ? new Storage({ apiEndpoint: `http://${o.emulatorHost}`, projectId: o.project, useAuthWithCustomEndpoint: false })
    : new Storage({ projectId: o.project });
  return storage.bucket(name) as unknown as SourceBucket;
}

/** Every object name and size of a bucket (listing only, no downloads). */
export async function listBucket(b: SourceBucket, pageSize = 1000): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  let pageToken: string | undefined;
  for (;;) {
    const [files, next] = await b.getFiles({ maxResults: pageSize, pageToken, autoPaginate: false });
    for (const f of files) out.set(f.name, Number(f.metadata?.size ?? -1));
    pageToken = next?.pageToken ?? undefined;
    if (!pageToken) break;
  }
  return out;
}
