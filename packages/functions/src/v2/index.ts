// firebase-functions/v2 (and the firebase-functions root since 6.0) for cinder.
//
//   import * as functions from "firebase-functions/v2"  ->  import * as functions from "@cinderdb/functions/v2"
//   import { onRequest } from "firebase-functions/https" ->  import { onRequest } from "@cinderdb/functions/https"

export * as https from "./https";
export * as firestore from "./firestore";
export * as identity from "./identity";
export * as storage from "./storage";
export * as scheduler from "./scheduler";
export * as pubsub from "./pubsub";
export * as tasks from "./tasks";
export * as database from "./database";
export * as logger from "../logger";
export * as params from "../params";
export { setGlobalOptions, type GlobalOptions } from "../definitions";
export { Change } from "@cinderdb/triggers";
export { onInit } from "../init";
