// Shape of a cinder.config.ts file for the cinder command.

import type { IncomingMessage } from "node:http";
import type { TlsOptions } from "node:tls";
import type { FirestoreIndex } from "@cinderdb/core";
import type { PolicyContext, Rule } from "@cinderdb/policy";
import type { AuthServerConfig } from "@cinderdb/auth/server";
import type { AuthorizeContext, AuthorizeResult } from "@cinderdb/storage/server";
import type { StorageAdapter, StorageOptions } from "@cinderdb/storage";
import type { CustomTokenSigner, WireServerOptions } from "@cinderdb/wire";
import type { CinderServerOptions } from "./server";

/**
 * Decides one browser storage request (upload, read, list, delete, update). `auth` is the caller, from the bearer
 * token verified the same way as the gateway's (null when signed out or the token is invalid). Deny by default.
 */
export type StorageAuthorize = (ctx: AuthorizeContext & { auth: PolicyContext | null }) => Promise<boolean | AuthorizeResult> | boolean | AuthorizeResult;

export interface CinderConfig {
  /** Your browser access rules (required for the gateway role). Evaluated by @cinderdb/policy, deny by default. */
  rules?: readonly Rule[];
  /** Roles this process serves (default: env CINDER_ROLES, else ["gateway"]). The --roles flag wins. See roles.ts. */
  roles?: string[] | "all";
  /**
   * Resolve a browser token to { uid, claims, expiresAt? } (return null to reject it). Optional: without it the
   * server verifies tokens as JWTs against CINDER_AUTH_JWKS_URL (with CINDER_AUTH_ISSUER / CINDER_AUTH_AUDIENCE).
   */
  authenticate?(token: string | undefined, req: IncomingMessage): Promise<(PolicyContext & { expiresAt?: number }) | null>;
  /** Default env CINDER_DATABASE_URL. */
  databaseUrl?: string;
  /** Direct connection for LISTEN. Default env CINDER_LISTEN_URL, else databaseUrl. */
  listenUrl?: string;
  /** Database ids to schemas. Default { "(default)": "public" }. */
  databases?: Record<string, string>;
  realtimeDatabase?: string;
  /** Path to a firestore.indexes.json (relative to the config file) for --migrate. */
  indexesFile?: string;
  extraIndexes?: FirestoreIndex[];
  /** Browser origins allowed to connect (default env CINDER_ALLOWED_ORIGINS, comma list; unset = any). */
  allowedOrigins?: string[];
  /** Default env PORT, else 7101. */
  port?: number;
  host?: string;
  allowAnonymous?: boolean;
  poolMax?: number;
  gateway?: CinderServerOptions["gateway"];
  /** The auth role. Everything else comes from the env the cinder-auth command reads (BETTER_AUTH_SECRET, ...). */
  auth?: {
    /** Admin RPC key (default env CINDER_AUTH_SERVER_KEY; unset = no admin RPC). */
    serverKey?: string;
    /** Options for createAuthServer (override the env). */
    options?: Partial<AuthServerConfig>;
  };
  /** The storage role. */
  storage?: {
    /** Backend (default from env: CINDER_STORAGE_S3_* or CINDER_STORAGE_DIR). */
    adapter?: StorageAdapter;
    /** Upload token secret (default env CINDER_STORAGE_SECRET, 32+ characters). */
    secret?: string;
    /** Bucket used when a request names none (default env CINDER_STORAGE_BUCKET, else "default"). */
    defaultBucket?: string;
    /** Buckets the console lists (default env CINDER_STORAGE_BUCKETS, else the default bucket). */
    buckets?: string[];
    /** Public origin of this server, for download URLs (default env CINDER_STORAGE_PUBLIC_URL / CINDER_PUBLIC_URL). */
    publicUrl?: string;
    /** Route prefix (default /storage). */
    basePath?: string;
    /** Largest upload in bytes (default 50 MB). */
    maxBytes?: number;
    /** Required for browser access: decides every request. Without it every browser storage request is denied. */
    authorize?: StorageAuthorize;
    /** More options for createStorage (aliases, private buckets, ...). */
    options?: Partial<StorageOptions>;
  };
  /**
   * The functions role: your functions module (a path relative to this file, or the imported module), whose
   * onDocument* / onSchedule exports run here. Default env CINDER_FUNCTIONS.
   */
  functions?: string | Record<string, unknown>;
  /**
   * The wire role: Google's own protocols (Firestore gRPC and REST v1, the Identity Toolkit, Firebase Storage REST)
   * on a port of their own, so the unmodified official SDKs connect by endpoint. Setting this (or env
   * CINDER_WIRE_PORT) makes `--roles all` include wire. See docs/wire.md.
   */
  wire?: {
    /** Default env CINDER_WIRE_PORT, else 7102. Binds to the same host as the main port. */
    port?: number;
    /**
     * Bearer tokens of trusted servers (firebase-admin, Google Cloud clients), 32+ characters each; they skip the
     * rules (default env CINDER_WIRE_ADMIN_TOKEN, comma list). "owner", what firebase-admin sends with
     * FIRESTORE_EMULATOR_HOST, is accepted only when listed: local development only.
     */
    adminTokens?: string[];
    /**
     * Addresses (IPs or CIDRs) whose credential-less admin calls count as admin on the Identity Toolkit admin API
     * (firebase-admin getAuth() sends `Bearer owner`) and the Cloud Storage JSON API (getStorage()); only the TCP peer
     * counts, never X-Forwarded-For (default env CINDER_WIRE_ADMIN_FROM, comma list). The admin tokens are accepted
     * there too. With neither, those admin APIs refuse every call.
     */
    adminFrom?: string[];
    /**
     * Development only, like the Firebase emulators (default env CINDER_WIRE_EMULATOR_MODE=1): the Identity Toolkit
     * and Cloud Storage admin APIs take `Bearer owner` from any address, and sign-in takes the unsigned custom tokens
     * firebase-admin mints when FIREBASE_AUTH_EMULATOR_HOST is set; ID tokens and session cookies are unsigned, and
     * emails are kept for GET /emulator/v1/projects/{p}/oobCodes instead of sent. Anyone can then act as admin and
     * sign in as anyone: refused with NODE_ENV=production.
     */
    emulatorMode?: boolean;
    /** Service accounts whose RS256 custom tokens (firebase-admin createCustomToken) sign-in accepts. */
    customTokenSigners?: CustomTokenSigner[];
    /** Service accounts whose V4 signed URLs (getSignedUrl) the Cloud Storage JSON API honours. */
    urlSigners?: CustomTokenSigner[];
    /** URL clients reach the wire port at, for storage session URIs and links (default env CINDER_WIRE_PUBLIC_URL; else from Host). */
    publicUrl?: string;
    /** When set, requests naming another project id are refused (default env CINDER_PROJECT_ID; unset = any). */
    projectId?: string;
    /** TLS for gRPC and HTTPS on the wire port (default env CINDER_WIRE_TLS_CERT_FILE + CINDER_WIRE_TLS_KEY_FILE). */
    tls?: TlsOptions;
    /** More options for createWireServer (limits, onAudit, ...). */
    options?: Partial<WireServerOptions>;
  };
  /**
   * The database role: a Firebase Realtime Database server (the firebase/database WebSocket protocol and the REST
   * API, with Realtime Database security rules) on a port of its own. Setting this (or env CINDER_DATABASE_PORT)
   * makes `--roles all` include database. See docs/database.md.
   */
  database?: {
    /** Default env CINDER_DATABASE_PORT, else 9000 (the emulator's port). Binds to the same host as the main port. */
    port?: number;
    /**
     * Namespaces served (the `<ns>` of `https://<ns>.firebaseio.com`; the first is the default). Default env
     * CINDER_DATABASE_NAMESPACES (comma list). "any" (emulator style) is allowed only with emulatorMode.
     */
    namespaces?: string[] | "any";
    /** Bearer tokens of trusted servers, 32+ characters each; they skip the rules (default env CINDER_DATABASE_ADMIN_TOKEN, comma list). */
    adminTokens?: string[];
    /**
     * Development only (default env CINDER_DATABASE_EMULATOR=1): accepts `owner` (firebase-admin with
     * FIREBASE_DATABASE_EMULATOR_HOST) as admin and connectDatabaseEmulator's mock user tokens, any namespace, and
     * open rules until rules are set.
     */
    emulatorMode?: boolean;
    /** Rules of a namespace that has none stored: "locked" (default), "open", or a rules document. */
    defaultRules?: "locked" | "open" | string;
    /** Postgres schema of the rtdb tables (default "public"). */
    schema?: string;
    /** More options for createDatabaseServer. */
    options?: Partial<import("@cinderdb/database").DatabaseServerOptions>;
  };
  /** The console role. */
  console?: {
    /** Admin password of the console, 32+ characters (default env CINDER_CONSOLE_TOKEN). */
    token?: string;
    /** Mark the session cookie Secure (default env CINDER_CONSOLE_SECURE_COOKIES=1); turn on behind HTTPS. */
    secureCookies?: boolean;
  };
  /** Prometheus metrics on /metrics. */
  metrics?: {
    /** Default true (env CINDER_METRICS=off turns them off). */
    enabled?: boolean;
    /** Bearer token(s) /metrics requires (default env CINDER_METRICS_TOKEN, comma list; unset = none). */
    token?: string | string[];
  };
}

/** Identity helper for typed config files: `export default defineConfig({ ... })`. */
export function defineConfig(c: CinderConfig): CinderConfig {
  return c;
}
