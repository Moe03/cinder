// Runs under Node with the default export conditions, so every @cinderdb import resolves to its built dist/ files,
// as in a bundler or a Node app. Prints one JSON line with what it observed. Config comes from CINDER_STACK_CONFIG.
import firebase from "@cinderdb/compat/app";
import "@cinderdb/compat/auth";
import "@cinderdb/compat/firestore";
import "@cinderdb/compat/storage";
import everything from "@cinderdb/compat";
import { getModularInstance } from "@cinderdb/compat";
import { getFirestore, doc, getDocFromCache } from "@cinderdb/web";
import { getApp } from "@cinderdb/web/app";

const out = {};
const config = JSON.parse(process.env.CINDER_STACK_CONFIG);
let step = "start";
const at = (name) => (step = name);
setTimeout(() => {
  console.log(JSON.stringify({ ...out, timedOutAt: step }));
  process.exit(0);
}, 20000).unref();
try {
  out.oneNamespace = everything === firebase && typeof firebase.firestore === "function" && typeof firebase.auth === "function" && typeof firebase.storage === "function";
  const app = firebase.initializeApp(config);
  out.sharedApp = getModularInstance(app) === getApp();
  const db = firebase.firestore();
  out.sharedFirestore = getModularInstance(db) === getFirestore(getApp());
  const cred = await firebase.auth().createUserWithEmailAndPassword(`dist-${Date.now()}@example.com`, "dist-password-123");
  at("newUser");
  out.newUser = cred.additionalUserInfo.isNewUser;
  const ref = db.collection("notes").doc(cred.user.uid);
  await ref.set({ text: "hi", at: firebase.firestore.FieldValue.serverTimestamp() });
  at("read");
  out.read = (await ref.get()).get("text");
  at("modularCache");
  out.modularCache = (await getDocFromCache(doc(getFirestore(getApp()), ref.path))).get("text");
  at("listened");
  out.listened = await new Promise((resolve) => {
    const off = db.collection("notes").where("text", "==", "hi").onSnapshot((s) => {
      off();
      resolve(s.size >= 1);
    });
  });
  const snap = await firebase.storage().ref(`dist/${cred.user.uid}.txt`).putString("hello");
  at("uploaded");
  out.uploaded = [snap.state, snap.totalBytes];
  at("downloaded");
  out.downloaded = await (await fetch(await snap.ref.getDownloadURL())).text();
  at("signOut");
  await firebase.auth().signOut();
  at("deniedSignedOut");
  out.deniedSignedOut = await ref.get().then(() => "ok", (e) => e.code);
  await app.delete();
} catch (e) {
  out.error = String(e?.code ?? "") + " " + String(e?.stack ?? e);
}
console.log(JSON.stringify(out));
process.exit(0);
