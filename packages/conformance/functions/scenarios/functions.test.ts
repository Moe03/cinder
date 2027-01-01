// Callables, HTTPS functions and Firestore, Auth and Storage triggers, exercised the way a team tests them against
// the emulator suite: the official web SDKs connected to the emulators, real writes, then waiting for the trigger's
// side effect. Runs unchanged against Google's emulators (the reference) and Cinder's `cinder emulators:start`.
import { deleteApp, initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth, signOut } from "firebase/auth";
import { connectFirestoreEmulator, deleteDoc, doc, getDoc, getFirestore, setDoc, updateDoc, type Firestore } from "firebase/firestore";
import { connectFunctionsEmulator, getFunctions, httpsCallable, type Functions } from "firebase/functions";
import { connectStorageEmulator, deleteObject, getStorage, ref, uploadBytes } from "firebase/storage";
import { withFunctionTriggersDisabled } from "@firebase/rules-unit-testing";

const PROJECT = "demo-fns";
const host = (v: string) => {
  const [h, p] = process.env[v]!.split(":");
  return { h: h!, p: Number(p) };
};
const FN_PORT = Number(process.env.FUNCTIONS_PORT);
let app: FirebaseApp;
let fns: Functions;
let owner: Firestore;
const run = Date.now().toString(36);

beforeAll(() => {
  app = initializeApp({ projectId: PROJECT, apiKey: "fake-api-key", storageBucket: `${PROJECT}.appspot.com`, authDomain: "localhost" }, `fns-${run}`);
  fns = getFunctions(app, "us-central1");
  connectFunctionsEmulator(fns, "127.0.0.1", FN_PORT);
  const auth = getAuth(app);
  const a = host("FIREBASE_AUTH_EMULATOR_HOST");
  connectAuthEmulator(auth, `http://${a.h}:${a.p}`, { disableWarnings: true });
  // A second app reads and writes as the emulator owner (no rules), like an admin script in a test.
  const adminApp = initializeApp({ projectId: PROJECT, apiKey: "fake-api-key", storageBucket: `${PROJECT}.appspot.com` }, `fns-owner-${run}`);
  owner = getFirestore(adminApp);
  const f = host("FIRESTORE_EMULATOR_HOST");
  connectFirestoreEmulator(owner, f.h, f.p, { mockUserToken: "owner" });
  const s = host("FIREBASE_STORAGE_EMULATOR_HOST");
  connectStorageEmulator(getStorage(adminApp), s.h, s.p, { mockUserToken: "owner" });
});
afterAll(async () => {
  await deleteApp(app).catch(() => {});
});

async function eventually<T>(fn: () => Promise<T | null | undefined>, ms = 20_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v !== null && v !== undefined) return v;
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for the trigger");
    await new Promise((r) => setTimeout(r, 200));
  }
}
const read = (path: string) => async () => {
  const s = await getDoc(doc(owner, path));
  return s.exists() ? s.data() : null;
};

describe("callable functions", () => {
  test("data in, result out", async () => {
    const r = await httpsCallable(fns, "add")({ a: 2, b: 40 });
    expect(r.data).toEqual({ sum: 42 });
  });
  test("an HttpsError reaches the client with its code, message and details", async () => {
    const e: any = await httpsCallable(fns, "add")({ a: "x" }).catch((x) => x);
    expect(e.code).toBe("functions/invalid-argument");
    expect(e.message).toBe("a and b must be numbers [400]");
    expect(e.details).toEqual({ got: ["string", "undefined"] });
  });
  test("any other error is INTERNAL and hides the message", async () => {
    const e: any = await httpsCallable(fns, "fails")({}).catch((x) => x);
    expect(e.code).toBe("functions/internal");
    expect(e.message).toBe("INTERNAL [500]");
  });
  test("signed out, request.auth is missing", async () => {
    await signOut(getAuth(app));
    const e: any = await httpsCallable(fns, "whoAmI")({}).catch((x) => x);
    expect(e.code).toBe("functions/unauthenticated");
  });
  test("signed in, request.auth has the user's uid and email", async () => {
    const email = `who.${run}@example.com`;
    const u = (await createUserWithEmailAndPassword(getAuth(app), email, "correct-horse-1")).user;
    const r = await httpsCallable(fns, "whoAmI")({});
    expect(r.data).toEqual({ uid: u.uid, email });
    await signOut(getAuth(app));
  });
  test("a streaming call yields each chunk, then the result", async () => {
    const { stream, data } = await httpsCallable<{ from: number }, { done: boolean; streamed: boolean }, number>(fns, "countdown").stream({ from: 3 });
    const chunks: number[] = [];
    for await (const c of stream) chunks.push(c);
    expect(chunks).toEqual([3, 2, 1]);
    expect(await data).toEqual({ done: true, streamed: true });
  });
  test("the same function called without streaming returns the result only", async () => {
    const r = await httpsCallable(fns, "countdown")({ from: 2 });
    expect(r.data).toEqual({ done: true, streamed: false });
  });
});

describe("HTTPS functions", () => {
  test("served at /{project}/{region}/{name}", async () => {
    const r = await fetch(`http://127.0.0.1:${FN_PORT}/${PROJECT}/us-central1/hello?name=cinder`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ hello: "cinder", method: "GET", path: "/" });
  });
  test("subpaths reach the function as req.path", async () => {
    const r = await fetch(`http://127.0.0.1:${FN_PORT}/${PROJECT}/us-central1/hello/a/b`, { method: "POST" });
    expect(await r.json()).toEqual({ hello: "world", method: "POST", path: "/a/b" });
  });
});

describe("Firestore triggers", () => {
  test("onDocumentCreated sees the new document and writes through firebase-admin", async () => {
    await setDoc(doc(owner, `orders/c-${run}`), { total: 21, status: "new" });
    expect(await eventually(read(`orders/c-${run}/audit/created`))).toEqual({ total: 42, by: "trigger" });
  });
  test("onDocumentUpdated gets before and after", async () => {
    await setDoc(doc(owner, `orders/u-${run}`), { total: 1, status: "new" });
    await updateDoc(doc(owner, `orders/u-${run}`), { status: "paid" });
    expect(await eventually(read(`orders/u-${run}/audit/status`))).toEqual({ from: "new", to: "paid" });
  });
  test("onDocumentDeleted gets the deleted data", async () => {
    await setDoc(doc(owner, `orders/d-${run}`), { total: 7, status: "new" });
    await eventually(read(`orders/d-${run}/audit/created`));
    await deleteDoc(doc(owner, `orders/d-${run}`));
    expect(await eventually(read(`deleted/d-${run}`))).toEqual({ total: 7 });
  });
  test("withFunctionTriggersDisabled: writes inside it run no trigger", async () => {
    await withFunctionTriggersDisabled(async () => {
      await setDoc(doc(owner, `orders/off-${run}`), { total: 5, status: "new" });
    });
    // A later write's trigger runs, so anything still queued for the first one would have run by now.
    await setDoc(doc(owner, `orders/on-${run}`), { total: 1, status: "new" });
    await eventually(read(`orders/on-${run}/audit/created`));
    await new Promise((r) => setTimeout(r, 1000));
    expect(await read(`orders/off-${run}/audit/created`)()).toBeNull();
  });
});

describe("Auth triggers", () => {
  test("auth.user().onCreate runs for a new email/password user", async () => {
    const email = `new.${run}@example.com`;
    const u = (await createUserWithEmailAndPassword(getAuth(app), email, "correct-horse-1")).user;
    const p = await eventually(read(`profiles/${u.uid}`));
    expect(p.email).toBe(email);
    expect(typeof (p.created as any)?.toMillis).toBe("function");
    await signOut(getAuth(app));
  });
});

describe("Storage triggers", () => {
  test("onObjectFinalized gets the object's name, size and content type", async () => {
    const st = getStorage(initializeApp({ projectId: PROJECT, apiKey: "fake-api-key", storageBucket: `${PROJECT}.appspot.com` }, `fns-st-${run}`));
    const s = host("FIREBASE_STORAGE_EMULATOR_HOST");
    connectStorageEmulator(st, s.h, s.p, { mockUserToken: "owner" });
    await uploadBytes(ref(st, `in/${run}.txt`), new TextEncoder().encode("hello"), { contentType: "text/plain" });
    expect(await eventually(read(`uploads/in_${run}.txt`))).toEqual({ size: 5, contentType: "text/plain", bucket: `${PROJECT}.appspot.com` });
    await deleteObject(ref(st, `in/${run}.txt`));
    expect(await eventually(read(`removed/in_${run}.txt`))).toEqual({ gone: true });
  });
});
