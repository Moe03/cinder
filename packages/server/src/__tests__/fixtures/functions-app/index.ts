// Functions folder for the all-roles tests, written as for Firebase: the functions role loads it through the
// firebase-functions shim. Synthetic behaviour only.
//   markSeen   marks every new post as seen; fails on purpose for "boom" posts (one attempt, then a dead letter)
//              until the document flags/markSeen has fixed: true (so a replay of the dead letter can succeed)
//   hello      HTTPS function
//   whoami     callable function: echoes the caller's uid
//   thumbnail  storage trigger: fails on purpose for objects named "bad-*" (no retry, then a dead letter)
import { onCall, onRequest } from "firebase-functions/v2/https";
import { onObjectFinalized } from "firebase-functions/v2/storage";
import { onDocumentCreated } from "@cinderdb/triggers/functions";

export const markSeen = onDocumentCreated({ document: "posts/{id}", name: "markSeen", maxAttempts: 1 }, async (e) => {
  if (e.params.id.startsWith("boom") && !(await e.data?.ref.firestore.doc("flags/markSeen").get())?.get("fixed")) throw new Error("boom on purpose");
  await e.data?.ref.update({ seen: true });
});

export const hello = onRequest((req, res) => {
  res.status(200).send(`hello ${req.query.name ?? "world"}`);
});

export const whoami = onCall((req) => ({ uid: req.auth?.uid ?? null }));

export const thumbnail = onObjectFinalized({ retry: false }, async (event) => {
  if (event.data.name.split("/").pop()!.startsWith("bad-")) throw new Error(`cannot read ${event.data.name}`);
});
