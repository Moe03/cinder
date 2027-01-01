// The functions the scenarios call and trigger: unchanged Firebase code (firebase-functions v2, plus one v1 auth
// trigger, which v2 has no non-blocking equivalent for).
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentCreated, onDocumentUpdated, onDocumentDeleted } = require("firebase-functions/v2/firestore");
const { onObjectFinalized, onObjectDeleted } = require("firebase-functions/v2/storage");
const functionsV1 = require("firebase-functions/v1");

initializeApp();
const db = () => getFirestore();

exports.add = onCall((request) => {
  const { a, b } = request.data ?? {};
  if (typeof a !== "number" || typeof b !== "number") throw new HttpsError("invalid-argument", "a and b must be numbers", { got: [typeof a, typeof b] });
  return { sum: a + b };
});

exports.whoAmI = onCall((request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "sign in first");
  return { uid: request.auth.uid, email: request.auth.token.email ?? null };
});

exports.fails = onCall(() => {
  throw new Error("secret internal detail");
});

exports.countdown = onCall(async (request, response) => {
  const from = Number(request.data?.from ?? 3);
  for (let i = from; i > 0; i--) {
    if (request.acceptsStreaming) await response.sendChunk(i);
  }
  return { done: true, streamed: !!request.acceptsStreaming };
});

exports.hello = onRequest((req, res) => {
  res.status(200).json({ hello: req.query.name ?? "world", method: req.method, path: req.path });
});

exports.onOrderCreated = onDocumentCreated("orders/{orderId}", async (event) => {
  const data = event.data.data();
  await db().doc(`orders/${event.params.orderId}/audit/created`).set({ total: data.total * 2, by: "trigger" });
});

exports.onOrderUpdated = onDocumentUpdated("orders/{orderId}", async (event) => {
  const before = event.data.before.data();
  const after = event.data.after.data();
  if (before.status === after.status) return;
  await db().doc(`orders/${event.params.orderId}/audit/status`).set({ from: before.status ?? null, to: after.status ?? null });
});

exports.onOrderDeleted = onDocumentDeleted("orders/{orderId}", async (event) => {
  await db().doc(`deleted/${event.params.orderId}`).set({ total: event.data.data().total });
});

exports.onUserCreated = functionsV1.auth.user().onCreate(async (user) => {
  await db().doc(`profiles/${user.uid}`).set({ email: user.email ?? null, created: FieldValue.serverTimestamp() });
});

exports.onUpload = onObjectFinalized(async (event) => {
  const name = event.data.name;
  await db().doc(`uploads/${name.replace(/\//g, "_")}`).set({ size: Number(event.data.size), contentType: event.data.contentType ?? null, bucket: event.data.bucket });
});

exports.onRemove = onObjectDeleted(async (event) => {
  await db().doc(`removed/${event.data.name.replace(/\//g, "_")}`).set({ gone: true });
});
