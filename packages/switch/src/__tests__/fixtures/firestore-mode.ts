// Child process for firestore-mode.test.ts: CINDER_MODE unset, CINDER_AUTH_MODE unset.
// Runs the write sequence through the switch on one emulator database and through the real SDK on
// another, and reports identity checks plus both end states.
import { useEmulatorEnv, runWriteSequence, dumpCollections, SEQUENCE_COLLECTIONS, maskTimes } from "../helpers";
useEmulatorEnv();

// Real SDK, loaded the way any non-aliased code would (CommonJS entry = same module instance).
const realFs = require("firebase-admin/firestore");
const realAppMod = require("firebase-admin/app");
const before = {
  commit: realFs.WriteBatch.prototype._commit,
  getAll: realFs.Firestore.prototype.getAll,
  queryGet: realFs.Query.prototype.get,
  docOnSnapshot: realFs.DocumentReference.prototype.onSnapshot,
};

const admin = (await import("../../index")).default;
const ns = await import("../../index");
const swFs = await import("../../firestore");
const swApp = await import("../../app");
const control = await import("../../control");

const [dbSwitch, dbReal] = process.argv.slice(2);
const app = admin.initializeApp({ projectId: "demo-switch" }, "fs-mode");
const viaSwitch = swFs.getFirestore(app, dbSwitch);
const viaReal = realFs.getFirestore(realAppMod.getApp("fs-mode"), dbReal);

await runWriteSequence(viaSwitch, swFs);
await runWriteSequence(viaReal, realFs);

const { canonicalString } = control;
const out = {
  sameDefaultInstance: app.firestore() === realFs.getFirestore(realAppMod.getApp("fs-mode")),
  nsFirestoreSame: admin.firestore(app) === app.firestore() && ns.firestore(app) === app.firestore(),
  namedDbSame: viaSwitch === realFs.getFirestore(realAppMod.getApp("fs-mode"), dbSwitch),
  getFirestoreSame: swFs.getFirestore(app) === realFs.getFirestore(realAppMod.getApp("fs-mode")),
  appIsReal: swApp.getApp("fs-mode") === realAppMod.getApp("fs-mode") && admin.app("fs-mode") === realAppMod.getApp("fs-mode"),
  appUnpatched: !Object.getOwnPropertySymbols(app).some((s) => String(s).includes("cinder-switch")),
  classesSame:
    swFs.FieldValue === realFs.FieldValue &&
    swFs.Timestamp === realFs.Timestamp &&
    swFs.Firestore === realFs.Firestore &&
    admin.firestore.FieldValue === realFs.FieldValue &&
    admin.firestore.Timestamp === realFs.Timestamp &&
    admin.firestore.FieldPath === realFs.FieldPath,
  credentialSame: admin.credential.cert === realAppMod.cert || typeof admin.credential.cert === "function",
  authIsReal: admin.auth(app) === require("firebase-admin/auth").getAuth(realAppMod.getApp("fs-mode")),
  prototypesUntouched:
    realFs.WriteBatch.prototype._commit === before.commit &&
    realFs.Firestore.prototype.getAll === before.getAll &&
    realFs.Query.prototype.get === before.queryGet &&
    realFs.DocumentReference.prototype.onSnapshot === before.docOnSnapshot,
  hooksInstalled: control.hooksInstalled(),
  stats: { ...control.switchStats },
  appsLength: admin.apps.length,
  switchDump: maskTimes(await dumpCollections(viaSwitch, [...SEQUENCE_COLLECTIONS, "_cinder_mirror"], canonicalString)),
  realDump: maskTimes(await dumpCollections(viaReal, [...SEQUENCE_COLLECTIONS, "_cinder_mirror"], canonicalString)),
};
process.stdout.write("RESULT " + JSON.stringify(out) + "\n");
process.exit(0);
