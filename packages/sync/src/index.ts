// @cinderdb/sync: keep Postgres current with Cloud Firestore during a migration (live copy from Firestore change
// events), check it (reconcile, completeness, existence check, drain check), fence the cutover, and replay
// Postgres-side writes back to Firestore for a rollback. One or more targets, each a Firestore database copied into
// one Postgres schema (config.ts).

export * from "./config";
export * from "./rules";
export * from "./mode";
export { applyEvents, emptyCounts, lockArgs, postgresOwns, readAuthority, setAuthority, type ApplyCounts, type ApplyOptions, type ApplyResult, type Authority, type Outcome } from "./apply";
export { CdcConsumer, type ConsumerOptions, type ConsumerStatus } from "./consumer";
export { decodeMessage, decodeDocumentEventData, rfc3339Micros, CdcDecodeError, type CdcEvent, type PubsubMessageLike } from "./event-decode";
export { synthMessage, encodeDocumentEventData, microsToRfc3339, microsToTs, type SynthDoc } from "./event-encode";
export { runReconcile, samplePaths, type Fetcher, type ReconcileOptions, type ReconcileReport } from "./reconcile";
export { runCompleteness, monitoringSource, type CompletenessReport, type MetricSource, type MinuteCounts } from "./completeness";
export { runExistCheck, firestoreExists, parseWeights, type ExistCheckOptions, type ExistCheckReport, type ExistsFn } from "./existcheck";
export { runDrainCheck, type DrainCheckOptions, type DrainReport } from "./drain-check";
export { runSweep, compareWithReceived, listByField, type SweepOptions, type SweepReport, type SweepDoc } from "./sweep";
export { audit, firestoreOrigin, FIRESTORE_ORIGIN, type AuditReport, type PostgresRowClass } from "./ownership";
export { runReverseReplay, chooseTarget, restTarget, toRestFields, toRestValue, REVERSE_REPLAY_SQL, type FirestoreTarget, type ReplayOptions, type ReplayReport, type Write } from "./reverse-replay";
export { FirestoreRest, fromFields, fromValue, refPath, restDocToSource, tsMicros, tokenFunction, TokenBucket, DATASTORE_SCOPE, type FirestoreRestOptions, type TokenSource } from "./firestore-rest";
export { PubsubRest, GoogleAuth, monitoringQuery, type PubsubConfig, type ReceivedMessage } from "./pubsub-rest";
export { ensureCdcSchema, CDC_SCHEMA_SQL, CDC_DROP_SQL } from "./schema";
export { TargetRuntime, jsonLogger, type Logger, type TargetRuntimeOptions } from "./target";
export { main, parseArgs } from "./main";
