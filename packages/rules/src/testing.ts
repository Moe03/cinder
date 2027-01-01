// A @firebase/rules-unit-testing-shaped helper: unit-test firestore.rules and storage.rules in-process, without an
// emulator, with the same engine Cinder runs in production.
//
//   const env = await initializeTestEnvironment({ firestore: { rules }, storage: { rules: storageRules } });
//   const alice = env.authenticatedContext("alice", { admin: true });
//   await assertSucceeds(alice.firestore().doc("users/alice").get());
//   await assertFails(env.unauthenticatedContext().firestore().collection("users").get());
//   await env.withSecurityRulesDisabled((ctx) => ctx.firestore().doc("users/bob").set({ name: "Bob" }));
//
// Data is held in memory in Cinder's wire encoding (timestamps as { __t: "ts", s, n }, references as
// { __t: "ref", p }); use the field value helpers below (serverTimestamp(), increment(), ...) in writes.

import type { Doc, Filter, PolicyContext, QuerySpec, WriteOp } from "@cinderdb/policy";
import { encodeData } from "@cinderdb/core/values";
import { runInMemory } from "@cinderdb/core/query";
import { createRulesPolicy, type RulesPolicy } from "./firestore";
import { createStorageAuthorize, type StorageAuthorizeContext, type StoredObjectMetadata } from "./storage";
import { applyOp } from "./writes";

export interface TestEnvironmentConfig {
  projectId?: string;
  firestore?: { rules: string };
  storage?: { rules: string; bucket?: string };
  /** Clock for request.time and serverTimestamp(); default the real clock. */
  now?: () => Date;
}

/** Error thrown by a denied request; `code` is "permission-denied" (Firestore) or "storage/unauthorized". */
export class PermissionDeniedError extends Error {
  constructor(
    readonly code: "permission-denied" | "storage/unauthorized",
    message: string
  ) {
    super(message);
    this.name = "PermissionDeniedError";
  }
}

// ---------- field values (wire encoding) ----------

export const serverTimestamp = () => ({ __fv: "serverTimestamp" });
export const deleteField = () => ({ __fv: "delete" });
export const increment = (n: number) => ({ __fv: "increment", v: n });
export const arrayUnion = (...v: unknown[]) => ({ __fv: "arrayUnion", v });
export const arrayRemove = (...v: unknown[]) => ({ __fv: "arrayRemove", v });
export const timestamp = (d: Date) => ({ __t: "ts", s: Math.floor(d.getTime() / 1000), n: (((d.getTime() % 1000) + 1000) % 1000) * 1_000_000 });
export const docRef = (path: string) => ({ __t: "ref", p: path });

// ---------- assertions ----------

/** Resolves with the promise's value; rethrows its error (so a denied request fails the test). */
export async function assertSucceeds<T>(p: Promise<T>): Promise<T> {
  return await p;
}

/** Resolves with the error when the promise is rejected as permission denied; throws otherwise. */
export async function assertFails(p: Promise<unknown>): Promise<PermissionDeniedError> {
  let value: unknown;
  try {
    value = await p;
  } catch (e) {
    if (e instanceof PermissionDeniedError) return e;
    throw new Error(`Expected request to fail with permission denied, but it failed with: ${(e as Error)?.message ?? e}`);
  }
  void value;
  throw new Error("Expected request to fail, but it succeeded.");
}

// ---------- in-memory firestore ----------

class MemoryStore {
  docs = new Map<string, Doc>();
  objects = new Map<string, StoredObjectMetadata>();
  private generation = 1;
  nextGeneration(): number {
    return this.generation++;
  }
}

export interface DocSnapshot {
  id: string;
  path: string;
  exists: boolean;
  data(): Doc | undefined;
}

export interface QuerySnapshot {
  docs: DocSnapshot[];
  size: number;
  empty: boolean;
}

const snap = (path: string, data: Doc | null): DocSnapshot => ({
  id: path.split("/").pop()!,
  path,
  exists: !!data,
  data: () => (data ? structuredClone(data) : undefined),
});

class Session {
  constructor(
    readonly env: RulesTestEnvironment,
    readonly ctx: PolicyContext | null
  ) {}
  async allowRead(path: string): Promise<void> {
    if (!this.ctx) return;
    if (!(await this.env.policy().check(this.ctx, "read", path))) throw new PermissionDeniedError("permission-denied", `get ${path}: permission denied`);
  }
  async allowList(spec: QuerySpec): Promise<void> {
    if (!this.ctx) return;
    if (!(await this.env.policy().check(this.ctx, "list", spec))) throw new PermissionDeniedError("permission-denied", `list ${spec.collectionId ?? spec.parent}: permission denied`);
  }
  async commit(ops: WriteOp[]): Promise<void> {
    if (this.ctx && !(await this.env.policy().checkWrites(this.ctx, ops))) {
      throw new PermissionDeniedError("permission-denied", `write ${ops.map((o) => o.path).join(", ")}: permission denied`);
    }
    const ms = this.env.now().getTime();
    const clock = { ts: { __t: "ts" as const, s: Math.floor(ms / 1000), n: (ms % 1000) * 1_000_000 } };
    for (const op of ops) {
      const before = this.env.store.docs.get(op.path) ?? null;
      if (op.op === "update" && !before) throw new Error(`update ${op.path}: no document to update`);
      if (op.op === "create" && before) throw new Error(`create ${op.path}: document already exists`);
      const after = applyOp(before, op, clock);
      if (after) this.env.store.docs.set(op.path, after);
      else this.env.store.docs.delete(op.path);
    }
  }
}

export class TestDocumentReference {
  constructor(
    private s: Session,
    readonly path: string
  ) {}
  get id(): string {
    return this.path.split("/").pop()!;
  }
  collection(id: string): TestQuery {
    return new TestQuery(this.s, { parent: `${this.path}/${id}`, where: [], orderBy: [] });
  }
  async get(): Promise<DocSnapshot> {
    await this.s.allowRead(this.path);
    return snap(this.path, this.s.env.store.docs.get(this.path) ?? null);
  }
  set(data: Doc, opts?: { merge?: boolean; mergeFields?: string[] }): Promise<void> {
    const merge = opts?.mergeFields ? opts.mergeFields : opts?.merge ? (true as const) : undefined;
    return this.s.commit([{ op: "set", path: this.path, data, ...(merge ? { merge } : {}) }]);
  }
  create(data: Doc): Promise<void> {
    return this.s.commit([{ op: "create", path: this.path, data }]);
  }
  update(data: Doc): Promise<void> {
    return this.s.commit([{ op: "update", path: this.path, data }]);
  }
  delete(): Promise<void> {
    return this.s.commit([{ op: "delete", path: this.path }]);
  }
}

export class TestQuery {
  constructor(
    protected s: Session,
    readonly spec: QuerySpec
  ) {}
  private with(patch: Partial<QuerySpec>): TestQuery {
    return new TestQuery(this.s, { ...this.spec, ...patch });
  }
  where(field: string, op: string, value: unknown): TestQuery {
    return this.with({ where: [...this.spec.where, { field, op, value } as Filter] });
  }
  /** Composite filter: `or(...)` / `and(...)` of { field, op, value } filters. */
  whereFilter(filter: Filter): TestQuery {
    return this.with({ where: [...this.spec.where, filter] });
  }
  orderBy(field: string, dir: "asc" | "desc" = "asc"): TestQuery {
    return this.with({ orderBy: [...this.spec.orderBy, { field, dir }] });
  }
  limit(n: number): TestQuery {
    return this.with({ limit: n });
  }
  limitToLast(n: number): TestQuery {
    return this.with({ limitToLast: n });
  }
  offset(n: number): TestQuery {
    return this.with({ offset: n });
  }
  async get(): Promise<QuerySnapshot> {
    await this.s.allowList(this.spec);
    const all = [...this.s.env.store.docs].map(([path, data]) => ({ path, data: encodeData(data) as Doc, raw: data }));
    const rows = runInMemory(this.spec as never, all);
    const docs = rows.map((r) => snap(r.path, r.raw));
    return { docs, size: docs.length, empty: !docs.length };
  }
}

export class TestCollectionReference extends TestQuery {
  get path(): string {
    return this.spec.parent;
  }
  doc(id?: string): TestDocumentReference {
    return new TestDocumentReference(this.s, `${this.spec.parent}/${id ?? crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`);
  }
  async add(data: Doc): Promise<TestDocumentReference> {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }
}

export class TestWriteBatch {
  private ops: WriteOp[] = [];
  constructor(private s: Session) {}
  set(ref: TestDocumentReference, data: Doc, opts?: { merge?: boolean }): this {
    this.ops.push({ op: "set", path: ref.path, data, ...(opts?.merge ? { merge: true as const } : {}) });
    return this;
  }
  update(ref: TestDocumentReference, data: Doc): this {
    this.ops.push({ op: "update", path: ref.path, data });
    return this;
  }
  create(ref: TestDocumentReference, data: Doc): this {
    this.ops.push({ op: "create", path: ref.path, data });
    return this;
  }
  delete(ref: TestDocumentReference): this {
    this.ops.push({ op: "delete", path: ref.path });
    return this;
  }
  commit(): Promise<void> {
    return this.s.commit(this.ops);
  }
}

export class TestFirestore {
  constructor(private s: Session) {}
  doc(path: string): TestDocumentReference {
    return new TestDocumentReference(this.s, path.replace(/^\/+|\/+$/g, ""));
  }
  collection(path: string): TestCollectionReference {
    return new TestCollectionReference(this.s, { parent: path.replace(/^\/+|\/+$/g, ""), where: [], orderBy: [] });
  }
  collectionGroup(id: string): TestQuery {
    return new TestQuery(this.s, { parent: "", collectionId: id, allDescendants: true, where: [], orderBy: [] });
  }
  batch(): TestWriteBatch {
    return new TestWriteBatch(this.s);
  }
}

// ---------- in-memory storage ----------

export class TestStorage {
  constructor(
    private env: RulesTestEnvironment,
    private ctx: PolicyContext | null
  ) {}
  private async allow(c: Omit<StorageAuthorizeContext, "request" | "bucket">): Promise<void> {
    if (!this.ctx) return;
    const authorize = this.env.storageAuthorize(this.ctx);
    const ok = await authorize({ ...c, bucket: this.env.bucket, request: new Request("http://cinder.test/storage") });
    if (!ok) throw new PermissionDeniedError("storage/unauthorized", `${c.action} ${c.path}: permission denied`);
  }
  /** Uploads `size` bytes (or the given bytes) at `path`. */
  async upload(path: string, data: Uint8Array | number, meta: { contentType?: string; customMetadata?: Record<string, string> } = {}): Promise<StoredObjectMetadata> {
    const size = typeof data === "number" ? data : data.byteLength;
    await this.allow({ action: "upload", path, size, contentType: meta.contentType ?? "" });
    const now = this.env.now().toISOString();
    const md: StoredObjectMetadata = {
      name: path,
      bucket: this.env.bucket,
      size: String(size),
      contentType: meta.contentType || "application/octet-stream",
      generation: String(this.env.store.nextGeneration()),
      metageneration: "1",
      timeCreated: now,
      updated: now,
      metadata: meta.customMetadata,
    };
    this.env.store.objects.set(path, md);
    return md;
  }
  async getMetadata(path: string): Promise<StoredObjectMetadata> {
    await this.allow({ action: "read", path });
    const md = this.env.store.objects.get(path);
    if (!md) throw Object.assign(new Error(`Object '${path}' does not exist.`), { code: "storage/object-not-found" });
    return structuredClone(md);
  }
  async updateMetadata(path: string, meta: { contentType?: string; customMetadata?: Record<string, string | null> }): Promise<StoredObjectMetadata> {
    await this.allow({ action: "update", path, contentType: meta.contentType });
    const md = this.env.store.objects.get(path);
    if (!md) throw Object.assign(new Error(`Object '${path}' does not exist.`), { code: "storage/object-not-found" });
    if (meta.contentType) md.contentType = meta.contentType;
    if (meta.customMetadata) {
      const custom = { ...(md.metadata ?? {}) } as Record<string, unknown>;
      for (const [k, v] of Object.entries(meta.customMetadata)) {
        if (v === null) delete custom[k];
        else custom[k] = v;
      }
      md.metadata = custom;
    }
    md.metageneration = String(Number(md.metageneration ?? 1) + 1);
    md.updated = this.env.now().toISOString();
    return structuredClone(md);
  }
  async delete(path: string): Promise<void> {
    await this.allow({ action: "delete", path });
    if (!this.env.store.objects.delete(path)) throw Object.assign(new Error(`Object '${path}' does not exist.`), { code: "storage/object-not-found" });
  }
  /** One folder level: { prefixes, items }. */
  async list(folder = ""): Promise<{ prefixes: string[]; items: string[] }> {
    const dir = folder.replace(/^\/+|\/+$/g, "");
    await this.allow({ action: "list", path: dir });
    const prefix = dir ? `${dir}/` : "";
    const prefixes = new Set<string>();
    const items: string[] = [];
    for (const name of [...this.env.store.objects.keys()].sort()) {
      if (!name.startsWith(prefix)) continue;
      const rest = name.slice(prefix.length);
      const i = rest.indexOf("/");
      if (i < 0) items.push(name);
      else prefixes.add(prefix + rest.slice(0, i));
    }
    return { prefixes: [...prefixes], items };
  }
}

// ---------- environment ----------

export class RulesTestContext {
  constructor(
    private env: RulesTestEnvironment,
    /** null = security rules disabled. */
    private ctx: PolicyContext | null
  ) {}
  firestore(): TestFirestore {
    if (!this.env.config.firestore && this.ctx) throw new Error("initializeTestEnvironment: no firestore rules configured");
    return new TestFirestore(new Session(this.env, this.ctx));
  }
  storage(): TestStorage {
    if (!this.env.config.storage && this.ctx) throw new Error("initializeTestEnvironment: no storage rules configured");
    return new TestStorage(this.env, this.ctx);
  }
}

export class RulesTestEnvironment {
  readonly store = new MemoryStore();
  readonly projectId: string;
  readonly bucket: string;
  private _policy: RulesPolicy | null = null;
  constructor(readonly config: TestEnvironmentConfig) {
    this.projectId = config.projectId ?? "demo-test";
    this.bucket = config.storage?.bucket ?? `${this.projectId}.appspot.com`;
    if (config.firestore) this._policy = this.makePolicy(config.firestore.rules);
    if (config.storage) createStorageAuthorize(config.storage.rules, { auth: () => null, getMetadata: async () => null });
  }
  now(): Date {
    return this.config.now ? this.config.now() : new Date();
  }
  private makePolicy(rules: string): RulesPolicy {
    const store = this.store;
    return createRulesPolicy(rules, { data: { getDoc: async (p) => structuredClone(store.docs.get(p) ?? null) }, now: () => this.now() });
  }
  policy(): RulesPolicy {
    if (!this._policy) throw new Error("initializeTestEnvironment: no firestore rules configured");
    return this._policy;
  }
  storageAuthorize(ctx: PolicyContext) {
    if (!this.config.storage) throw new Error("initializeTestEnvironment: no storage rules configured");
    const store = this.store;
    return createStorageAuthorize(this.config.storage.rules, {
      auth: () => (ctx.uid ? ctx : null),
      getMetadata: async (_b, p) => structuredClone(store.objects.get(p) ?? null),
      firestore: { getDoc: async (p) => structuredClone(store.docs.get(p) ?? null) },
      now: () => this.now(),
    });
  }
  /** A signed-in user; `tokenOptions` are extra ID token claims (custom claims, email, email_verified, ...). */
  authenticatedContext(uid: string, tokenOptions: Record<string, unknown> = {}): RulesTestContext {
    const now = Math.floor(this.now().getTime() / 1000);
    const claims = {
      iss: `https://securetoken.google.com/${this.projectId}`,
      aud: this.projectId,
      iat: now,
      exp: now + 3600,
      auth_time: now,
      firebase: { sign_in_provider: "custom", identities: {} },
      ...tokenOptions,
      sub: uid,
      user_id: uid,
    };
    return new RulesTestContext(this, { uid, claims });
  }
  unauthenticatedContext(): RulesTestContext {
    return new RulesTestContext(this, { uid: null, claims: {} });
  }
  /** Runs `fn` with a context that bypasses the rules (to seed data). */
  async withSecurityRulesDisabled(fn: (ctx: RulesTestContext) => Promise<void> | void): Promise<void> {
    await fn(new RulesTestContext(this, null));
  }
  /** Replaces the firestore rules. */
  async updateFirestoreRules(rules: string): Promise<void> {
    this._policy = this.makePolicy(rules);
    this.config.firestore = { rules };
  }
  async clearFirestore(): Promise<void> {
    this.store.docs.clear();
  }
  async clearStorage(): Promise<void> {
    this.store.objects.clear();
  }
  async cleanup(): Promise<void> {
    this.store.docs.clear();
    this.store.objects.clear();
  }
}

/** Compiles the rules (throwing RulesSyntaxError / RulesCompileError like a failed deploy) and returns the environment. */
export async function initializeTestEnvironment(config: TestEnvironmentConfig): Promise<RulesTestEnvironment> {
  return new RulesTestEnvironment({ ...config });
}
