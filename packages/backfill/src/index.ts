// @cinderdb/backfill: load Cloud Firestore data into Postgres (export files or the live API), keep it current
// with a timestamp tail, and verify it document by document. Nothing in this package writes to Firestore.
//
// Light entry points without firebase-admin: "@cinderdb/backfill/export-reader", "/load", "/verify", "/pg-util",
// "/canonical", "/types". This index also exports the API reader and the tail, which need firebase-admin.

export * from "./types";
export * from "./filters";
export { canonicalJson, contentHash, sampledPath } from "./canonical";
export { ExportSource, readExport, readExportStartMicros, type ExportSourceOptions } from "./export-reader";
export { ApiSource, discoverCollectionIds, partitionGroup, snapshotToSourceDoc, toEncoded, type ApiSourceOptions, type ConvertStats } from "./api-reader";
export { runLoad, EmptySourceError, prepareBatch, prepareConnection, upsertPrepared, type ConflictMode, type LoadOptions, type LoadReport, type PreparedBatch, type BatchItem } from "./load";
export { runVerify, type VerifyOptions, type VerifyReport, type CollectionReport } from "./verify";
export { runTail, runTailLoop, type TailCollection, type TailOptions, type TailReport, type TailGroupReport } from "./tail";
export { ensureSchema, makePool, ORIGIN_LEDGER_SQL, BACKFILL_SCHEMA_SQL, SECONDARY_INDEXES } from "./pg-util";
