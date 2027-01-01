// A Firebase functions entry file as it exists in a Firebase project, mixing v1 and v2 exports.
// It is loaded unchanged: the cinder-functions host resolves the firebase-functions and firebase-admin imports.
import * as functions from "firebase-functions";
import { onCall, onRequest, HttpsError } from "firebase-functions/v2/https";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { onObjectFinalized } from "firebase-functions/v2/storage";
import { beforeUserCreated } from "firebase-functions/v2/identity";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { setGlobalOptions } from "firebase-functions/v2";
import * as logger from "firebase-functions/logger";
import { initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { helper } from "./helper";

setGlobalOptions({ region: "europe-west1", maxInstances: 10 });
initializeApp();
const db = () => getFirestore();

export const hello = onRequest({ cors: true }, (req, res) => {
  logger.info("hello", { path: req.path });
  res.json({ path: req.path, query: req.query, body: req.body, method: req.method });
});

export const add = onCall((request) => {
  const { a, b } = request.data ?? {};
  if (typeof a !== "number" || typeof b !== "number") throw new HttpsError("invalid-argument", "a and b must be numbers", { got: typeof a });
  if (a < 0) throw new HttpsError("permission-denied", "no negatives");
  if (a === 13) throw new Error("secret internal detail");
  return { sum: a + b, uid: request.auth?.uid ?? null, helper: helper() };
});

export const v1hello = functions.https.onRequest((req, res) => {
  res.status(201).set("x-fixture", "v1").send(`v1 ${req.method} ${req.path}`);
});

export const v1double = functions.region("europe-west1").runWith({ memory: "256MB" }).https.onCall((data, context) => ({
  doubled: data.n * 2,
  uid: context.auth?.uid ?? null,
}));

export const auditV1 = functions.firestore.document("posts/{postId}").onCreate(async (snap, context) => {
  await db().doc(`audit/${context.params.postId}`).set({ title: snap.data().title, via: "v1", eventType: context.eventType });
});

export const auditV2 = onDocumentCreated("posts/{postId}", async (event) => {
  await db().doc(`audit2/${event.params.postId}`).set({ title: event.data?.data().title ?? null });
});

export const welcome = functions.auth.user().onCreate(async (user, context) => {
  await db()
    .doc(`welcome/${user.uid}`)
    .set({ email: user.email ?? null, count: FieldValue.increment(1), eventType: context.eventType }, { merge: true });
});

export const goodbye = functions.auth.user().onDelete(async (user) => {
  await db().doc(`welcome/${user.uid}`).set({ deleted: true }, { merge: true });
});

export const thumbs = onObjectFinalized(async (event) => {
  await db()
    .doc(`uploads/${encodeURIComponent(event.data.name)}`)
    .set({ bucket: event.bucket, name: event.data.name, size: event.data.size ?? null, type: event.type, count: FieldValue.increment(1) }, { merge: true });
});

export const v1thumbs = functions.storage.bucket("other-bucket").object().onFinalize(async (object, context) => {
  await db().doc(`uploads-other/${encodeURIComponent(object.name!)}`).set({ resource: context.resource.name });
});

export const gate = beforeUserCreated((event) => {
  if (event.data.email?.endsWith("@blocked.test")) throw new HttpsError("permission-denied", "sign-ups from this domain are closed");
  return { customClaims: { plan: "free" }, displayName: event.data.displayName ?? "New user" };
});

export const nightly = onSchedule("every 24 hours", async () => {
  await db().doc("meta/nightly").set({ ran: true });
});

export const v1weekly = functions.pubsub.schedule("0 3 * * 1").timeZone("Europe/Berlin").onRun(async () => null);

export const legacyTopic = functions.pubsub.topic("events").onPublish(async () => {});

export const admin = {
  ping: onCall(() => "pong"),
};
