// functions.firestore (v1): document(path).onCreate / onUpdate / onDelete / onWrite with (snap | change, context).

import { v1Document } from "@cinderdb/triggers";
import type { BuilderOptions } from "./options";

export { Change } from "@cinderdb/triggers";
export type { DocumentSnapshot, QueryDocumentSnapshot } from "@cinderdb/admin";

function docOpts(o: BuilderOptions, database?: string) {
  return { timeoutSeconds: o.timeoutSeconds, ...(database ? { database } : {}) };
}

export function _firestore(o: BuilderOptions) {
  const document = (path: string, database?: string) => v1Document(path, docOpts(o, database));
  return {
    document: (path: string) => document(path),
    database: (database: string) => ({
      document: (path: string) => document(path, database),
      namespace: (_ns: string) => ({ document: (path: string) => document(path, database) }),
    }),
    /** Firestore namespaces do not exist outside Datastore mode; the default database is used. */
    namespace: (_ns: string) => ({ document: (path: string) => document(path) }),
  };
}

const d = _firestore({});
export const document = d.document;
export const database = d.database;
export const namespace = d.namespace;
