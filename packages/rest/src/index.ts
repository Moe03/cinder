// @cinderdb/rest: the HTTP API for trusted server callers, its remote client, and Firestore REST JSON helpers.
// Workers-safe (no node:* imports here). The Node keep-alive transport is at "@cinderdb/rest/node-keepalive-fetch".

export {
  createDocstoreHandler,
  toNodeHandler,
  timingSafeEqualStrings,
  tenantsOfPaths,
  DOCSTORE_KEY_HEADER,
  DEFAULT_DATABASE,
  REQUEST_INFO_MAX_PATHS,
  type DocstoreHandlerOptions,
  type RestRequestInfo,
  type StoreResolver,
} from "./server";
export { RemoteDocStore, RemoteTransaction, remoteDocStoreFromEnv, setRemoteDocstoreFetch, type RemoteDocStoreOptions } from "./remote-store";
export { MemoryDocStore } from "./memory-store";
export { structuredQueryToSpec, normaliseParent } from "./structured-query";
export {
  documentName,
  fromTypedFields,
  fromTypedValue,
  toFirestoreDoc,
  toTypedFields,
  toTypedValue,
  type FirestoreDocJson,
  type ResourceContext,
} from "./firestore-json";
export type { DocRecord, DocStoreLike, QuerySpec, WireDoc, WriteOp, WritePrecondition } from "./types";
