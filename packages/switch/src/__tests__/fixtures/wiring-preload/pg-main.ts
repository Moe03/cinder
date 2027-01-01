// Preload fixture, postgres mode: firebase-admin imports must hand out docstore instances.
// Env: CINDER_MODE=postgres, DOCSTORE_DATABASE_URL=<throwaway local db> (read by @cinderdb/admin).
import admin from "firebase-admin";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

async function main() {
  const facade: any = require("@cinderdb/admin");
  const app = admin.initializeApp({ projectId: "demo-switch" }, "pg-preload");
  const named: any = getFirestore(app, "(default)");
  const viaNs: any = admin.firestore(app);
  viaNs.settings({ ignoreUndefinedProperties: true });
  await named.ensureSchema();
  await viaNs.collection("users").doc("p1").set({ n: FieldValue.increment(5), at: FieldValue.serverTimestamp(), skip: undefined });
  const d = (await named.doc("users/p1").get()).data();
  const out = {
    defaultIsSwitch: (admin as any).__cinderSwitch === true,
    namedIsDocstore: named instanceof facade.Firestore,
    nsIsDocstore: Object.getPrototypeOf(viaNs) === facade.Firestore.prototype,
    wrote: d?.n === 5 && typeof d?.at?.toMillis === "function" && !("skip" in d),
  };
  await facade.closeDocstore();
  process.stdout.write("RESULT " + JSON.stringify(out) + "\n");
  process.exit(0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
