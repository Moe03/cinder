// Shared types for the docstore parity harness.
// Scenarios are written against the firebase-admin/firestore API only, so the same code runs
// against the real SDK (pointed at the emulator) and against /admin.

import type * as AdminFs from "firebase-admin/firestore";

export type Firestore = AdminFs.Firestore;

/** The class/value exports a scenario may use. Each backend supplies its own implementations. */
export interface FsModule {
  FieldValue: typeof AdminFs.FieldValue;
  FieldPath: typeof AdminFs.FieldPath;
  Timestamp: typeof AdminFs.Timestamp;
  Filter: typeof AdminFs.Filter;
  GeoPoint: typeof AdminFs.GeoPoint;
  AggregateField?: typeof AdminFs.AggregateField;
}

export interface Listener {
  /** Resolves with the next normalised snapshot event (or rejects after timeoutMs). */
  next(timeoutMs?: number): Promise<unknown>;
  /** Waits until no event arrives for quietMs and returns everything received meanwhile. */
  drain(quietMs?: number): Promise<unknown[]>;
  stop(): void;
}

export interface Ctx {
  db: Firestore;
  /** The same database through a client with settings({ useBigInt: true }): integers read as BigInt. */
  exact: Firestore;
  fs: FsModule;
  backend: "emulator" | "docstore";
  /** Root collection unique to this scenario. `col('x')` gives `<scenarioId>_x`. */
  col(suffix?: string): AdminFs.CollectionReference;
  /** Unique collection id (for collection groups), same on both backends. */
  id(suffix: string): string;
  /** Record a value under a label; it is normalised and compared across backends. */
  rec(label: string, value: unknown): void;
  /** Run fn, record its result (normalised) or its error code. Never throws. */
  attempt(label: string, fn: () => unknown): Promise<unknown>;
  /** Start an onSnapshot listener on a doc ref or query. */
  listen(target: AdminFs.DocumentReference | AdminFs.Query): Listener;
  /** Time an operation for the per-op latency report (used by the bench, optional in scenarios). */
  time<T>(op: string, fn: () => Promise<T>): Promise<T>;
}

export interface Scenario {
  id: string;
  group: string;
  description?: string;
  /** Needs onSnapshot. */
  realtime?: boolean;
  /** Takes more than a few seconds on the emulator; only runs with --slow or a matching --filter. */
  slow?: boolean;
  timeoutMs?: number;
  run(ctx: Ctx): Promise<void>;
}

export type Recorded = { label: string; value: unknown }[];

export interface BackendRun {
  ok: boolean;
  records: Recorded;
  /** Error thrown out of the scenario itself (not captured by attempt). */
  crash?: string;
  ms: number;
}
