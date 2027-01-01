// Firestore emulator conventions, for local development and tests only (`cinder emulators:start`).
//
//   DELETE /emulator/v1/projects/{project}/databases/{database}/documents   clears the database (rules-unit-testing
//                                                                            clearFirestore(), every test suite's reset)
//   emulatorTokenAuth()   accepts the tokens the emulators accept: the unsigned `mockUserToken` JWTs the SDKs build
//                         (alg "none", `connectFirestoreEmulator(db, host, port, { mockUserToken })`) and, unverified,
//                         any other JWT. Expiry is ignored, as the emulators do (mock tokens default to iat 0).
//
// Never mount these on a server that holds real data: anyone could wipe it or claim to be anyone.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Pool } from "pg";
import { schemaForDatabaseId } from "@cinderdb/core";
import type { AuthResult } from "./firestore";

/** These helpers trust whoever calls: they do not run in production, whatever the configuration says. */
function developmentOnly(what: string): void {
  if (process.env.NODE_ENV === "production") throw new Error(`cinder wire: ${what} is for development only and is refused with NODE_ENV=production`);
}

function b64urlJson(part: string): any {
  try {
    return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * The claims of an emulator-style token: any three-part JWT, its signature not checked. Returns null for anything
 * else (for example "owner", which the wire server treats as an admin token when listed in adminTokens).
 */
export function decodeEmulatorToken(token: string): AuthResult | null {
  developmentOnly("decodeEmulatorToken (signatures are not checked)");
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const header = b64urlJson(parts[0]!);
  const claims = b64urlJson(parts[1]!);
  if (!header || typeof header !== "object" || !claims || typeof claims !== "object" || Array.isArray(claims)) return null;
  const uid = typeof claims.sub === "string" && claims.sub ? claims.sub : typeof claims.user_id === "string" && claims.user_id ? claims.user_id : null;
  if (!uid) return null;
  // A finite far-future expiry: the wire server reads a non-finite expiresAt as "use the exp claim" (mock tokens have exp 3600).
  return { uid, claims, expiresAt: Number.MAX_SAFE_INTEGER };
}

/** `authenticate` for createWireServer in a development stack: emulator tokens first, then `verify` (if given). */
export function emulatorTokenAuth(verify?: (token: string) => Promise<AuthResult | null>): (token: string) => Promise<AuthResult | null> {
  developmentOnly("emulatorTokenAuth (signatures are not checked)");
  return async (token) => {
    if (verify) {
      const r = await verify(token).catch(() => null);
      if (r) return r;
    }
    return decodeEmulatorToken(token);
  };
}

export interface FirestoreEmulatorOptions {
  pool: Pool;
  /** The project served (DELETE for another project succeeds and clears nothing: its data is not here). */
  projectId: string;
  /** Firestore database ids to Postgres schemas (default { "(default)": "public" }), as for createWireServer. */
  databases?: Record<string, string>;
  /** Called after a database was cleared (for example to clear caches). */
  onCleared?: (databaseId: string) => void | Promise<void>;
}

/**
 * The Firestore emulator's admin endpoint that deletes every document of a database. Documents are removed with
 * TRUNCATE, like the emulator's reset: no trigger and no listener sees one delete per document.
 */
export function createFirestoreEmulatorHandler(opts: FirestoreEmulatorOptions): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  developmentOnly("createFirestoreEmulatorHandler (anyone can delete every document)");
  const databases = opts.databases && Object.keys(opts.databases).length ? opts.databases : { "(default)": schemaForDatabaseId("(default)") };
  return async (req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    const m = /^\/emulator\/v1\/projects\/([^/]+)\/databases\/([^/]+)\/documents$/.exec(path);
    if (!m || req.method !== "DELETE") return false;
    const projectId = decodeURIComponent(m[1]!);
    const databaseId = decodeURIComponent(m[2]!);
    const schema = databases[databaseId];
    if (projectId === opts.projectId && schema) {
      const s = `"${schema.replace(/"/g, '""')}"`;
      await opts.pool.query(`truncate ${s}.docstore_docs, ${s}.docstore_write_keys`);
      await opts.onCleared?.(databaseId);
    }
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
    return true;
  };
}
