// Wiring fixture: every import style the code base uses, resolved by the runtime's alias mechanism
// (Bun tsconfig paths, Bun --tsconfig-override, Node register.cjs). Prints RESULT <json>.
import * as adminNs from "firebase-admin";
import adminDefault from "firebase-admin";
import { getFirestore, FieldValue, FieldPath, Timestamp } from "firebase-admin/firestore";
import type { Firestore, QueryDocumentSnapshot } from "firebase-admin/firestore";
import { initializeApp, getApps, cert } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import type { firestore } from "firebase-admin";

process.env.FIRESTORE_EMULATOR_HOST = process.env.CINDER_TEST_EMULATOR_HOST || "127.0.0.1:8389";
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

async function main() {
  const adminReq = require("firebase-admin");
  const fsReq = require("firebase-admin/firestore");
  const fsDyn: any = await import("firebase-admin/firestore");
  const authDyn: any = await import("firebase-admin/auth");
  const storageMod: any = require("firebase-admin/storage");
  const control: any = require("../../../control");

  const app = adminNs.initializeApp({ projectId: "demo-switch" }, "wiring-" + process.pid);
  const db: Firestore = app.firestore();
  const typed: firestore.Firestore = adminNs.firestore(app);
  const id = "wiring-" + Math.random().toString(36).slice(2, 8);
  const named = getFirestore(app, id);
  await named.doc("w/1").set({ at: FieldValue.serverTimestamp(), n: FieldValue.increment(2) });
  const snap = (await named.collection("w").get()).docs[0] as QueryDocumentSnapshot;
  await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-switch/databases/${id}/documents`, { method: "DELETE" });

  const out = {
    nsMarked: (adminNs as any).__cinderSwitch === true,
    defaultMarked: (adminDefault as any).__cinderSwitch === true,
    requireMarked: adminReq.__cinderSwitch === true || adminReq.default?.__cinderSwitch === true,
    firestoreMarked: fsReq.__cinderSwitch === true && fsDyn.__cinderSwitch === true,
    authMarked: authDyn.__cinderSwitch === true,
    storageIsReal: !storageMod.__cinderSwitch && typeof storageMod.getStorage === "function",
    staticsShared: adminNs.firestore.FieldValue === FieldValue && adminDefault.firestore.Timestamp === Timestamp && adminReq.firestore.FieldPath === FieldPath,
    sameDb: db === typed && db === getFirestore(app),
    appsLive: adminNs.apps.some((a: any) => a?.name === app.name) && getApps().some((a) => a.name === app.name) && adminNs.app(app.name) === app,
    certFn: typeof cert === "function" && adminNs.credential.cert === cert,
    authFn: typeof getAuth(app).verifyIdToken === "function",
    roundTrip: snap.get("n") === 2 && snap.get("at") instanceof Timestamp,
    realFallbacks: [...control.realSdkPathFallbacks],
    realDir: control.realAdminDir(),
  };
  process.stdout.write("RESULT " + JSON.stringify(out) + "\n");
  process.exit(0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
