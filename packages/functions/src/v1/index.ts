// firebase-functions v1 (the firebase-functions root before 6.0, and firebase-functions/v1) for cinder.
//
//   import * as functions from "firebase-functions"     ->  import * as functions from "@cinderdb/functions"
//   import * as functions from "firebase-functions/v1"  ->  import * as functions from "@cinderdb/functions/v1"
//
//   functions.https.onRequest / onCall, functions.firestore.document(...), functions.auth.user(),
//   functions.storage.object() / bucket(...), functions.pubsub.schedule(...), functions.region(...),
//   functions.runWith(...), functions.config(), functions.logger, functions.params

import { _auth } from "./auth";
import { _firestore } from "./firestore";
import { _https } from "./https";
import type { BuilderOptions, RuntimeOptions } from "./options";
import { _pubsub } from "./pubsub";
import { _storage } from "./storage";
import * as database from "./database";
import * as tasks from "./tasks";

export * as https from "./https";
export * as firestore from "./firestore";
export * as auth from "./auth";
export * as storage from "./storage";
export * as pubsub from "./pubsub";
export * as database from "./database";
export * as tasks from "./tasks";
export * as logger from "../logger";
export * as params from "../params";
export { config } from "./config";
export { Change } from "@cinderdb/triggers";
export { HttpsError } from "../errors";
export type { EventContext, RuntimeOptions } from "./options";
export { onInit } from "../init";

/** What functions.region(...) and functions.runWith(...) return; regions and sizing are accepted and ignored. */
export class FunctionBuilder {
  constructor(private readonly options: BuilderOptions = {}) {}

  region(...regions: string[]): FunctionBuilder {
    return new FunctionBuilder({ ...this.options, regions });
  }

  runWith(options: RuntimeOptions): FunctionBuilder {
    return new FunctionBuilder({ ...this.options, ...options });
  }

  get https() {
    return _https(this.options);
  }
  get firestore() {
    return _firestore(this.options);
  }
  get auth() {
    return _auth(this.options);
  }
  get storage() {
    return _storage(this.options);
  }
  get pubsub() {
    return _pubsub(this.options);
  }
  get database() {
    return database;
  }
  get tasks() {
    return tasks;
  }
}

export function region(...regions: string[]): FunctionBuilder {
  return new FunctionBuilder({ regions });
}

export function runWith(options: RuntimeOptions): FunctionBuilder {
  return new FunctionBuilder(options);
}
