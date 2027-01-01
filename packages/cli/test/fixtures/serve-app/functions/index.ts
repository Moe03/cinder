// A Firebase functions folder, unchanged Firebase imports, for the `cinder serve` events test. Synthetic data only.
//   recordSignup  v1 auth trigger: remembers every created user
//   gate          v2 blocking function: refuses sign-ups of addresses that start with "blocked"
//   recordUpload  v2 storage trigger: remembers every finalized object
//   seen          HTTPS function: what the triggers saw, so the test can ask the running server
import * as functions from "firebase-functions/v1";
import { onRequest } from "firebase-functions/v2/https";
import { beforeUserCreated, HttpsError } from "firebase-functions/v2/identity";
import { onObjectFinalized } from "firebase-functions/v2/storage";

const seenEvents = { created: [] as { uid: string; email: string | undefined }[], finalized: [] as { bucket: string; name: string; size: string; contentType?: string }[] };

export const recordSignup = functions.auth.user().onCreate((user) => {
  seenEvents.created.push({ uid: user.uid, email: user.email });
});

export const gate = beforeUserCreated((event) => {
  if (event.data?.email?.startsWith("blocked")) throw new HttpsError("permission-denied", "sign-ups from this address are closed");
  return { displayName: "Checked by gate" };
});

export const recordUpload = onObjectFinalized((event) => {
  seenEvents.finalized.push({ bucket: event.data.bucket, name: event.data.name, size: String(event.data.size), contentType: event.data.contentType });
});

export const seen = onRequest((_req, res) => {
  res.status(200).json(seenEvents);
});
