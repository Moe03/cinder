// Runs in a real browser (bundled with Bun.build for the browser, so `firebase/firestore` is the browser build that
// talks WebChannel). The test drives it with page.evaluate: window.wire.open(...) then window.wire.run(...).
import { initializeApp, deleteApp, type FirebaseApp } from "firebase/app";
import {
  initializeFirestore,
  connectFirestoreEmulator,
  persistentLocalCache,
  persistentMultipleTabManager,
  memoryLocalCache,
  terminate,
  clearIndexedDbPersistence,
  doc,
  collection,
  setDoc,
  getDoc,
  getDocFromCache,
  getDocsFromCache,
  query,
  where,
  orderBy,
  type Firestore,
} from "firebase/firestore";
import * as fa from "firebase/auth";
import { norm, scenarios, resumeScenario, collect } from "../web-scenarios";

interface OpenOptions {
  name: string;
  host: string;
  port: number;
  persistence?: boolean;
  longPolling?: "force" | "auto" | "off";
  auth?: string;
}

const dbs = new Map<string, { app: FirebaseApp; db: Firestore }>();
const listeners = new Map<string, ReturnType<typeof collect>>();

const api = {
  async open(o: OpenOptions) {
    const app = initializeApp({ projectId: "demo-wire", apiKey: "fake-api-key", appId: "1:1:web:1", authDomain: "localhost" }, o.name);
    const db = initializeFirestore(app, {
      localCache: o.persistence ? persistentLocalCache({ tabManager: persistentMultipleTabManager() }) : memoryLocalCache(),
      ...(o.longPolling === "force" ? { experimentalForceLongPolling: true } : o.longPolling === "off" ? { experimentalAutoDetectLongPolling: false } : {}),
    });
    connectFirestoreEmulator(db, o.host, o.port);
    if (o.auth) fa.connectAuthEmulator(fa.getAuth(app), o.auth, { disableWarnings: true });
    dbs.set(o.name, { app, db });
    return true;
  },
  async close(name: string) {
    const x = dbs.get(name);
    if (!x) return;
    dbs.delete(name);
    await terminate(x.db).catch(() => {});
    await deleteApp(x.app).catch(() => {});
  },
  async clearPersistence(name: string) {
    const x = dbs.get(name)!;
    await terminate(x.db);
    await clearIndexedDbPersistence(x.db);
  },
  /** Runs a scenario from the shared corpus; returns its records (normalised in the page). */
  async run(scenario: string, names: string[], p: string) {
    const out: unknown[] = [];
    const rec = (label: string, v: unknown) => out.push([label, norm(v)]);
    const [a, b] = names.map((n) => dbs.get(n)!.db);
    if (scenario === "resume") await resumeScenario(a, b, rec, p);
    else await scenarios[scenario](a, rec, p);
    return out;
  },
  async set(name: string, path: string, data: any) {
    await setDoc(doc(dbs.get(name)!.db, path), data);
    return true;
  },
  async get(name: string, path: string) {
    const s = await getDoc(doc(dbs.get(name)!.db, path));
    return { exists: s.exists(), data: s.exists() ? norm(s.data()) : null, fromCache: s.metadata.fromCache };
  },
  async getFromCache(name: string, path: string) {
    try {
      const s = await getDocFromCache(doc(dbs.get(name)!.db, path));
      return { exists: s.exists(), data: s.exists() ? norm(s.data()) : null };
    } catch (e: any) {
      return { error: e?.code ?? String(e) };
    }
  },
  async queryFromCache(name: string, col: string) {
    const s = await getDocsFromCache(query(collection(dbs.get(name)!.db, col), orderBy("v")));
    return s.docs.map((d) => d.id);
  },
  /** Starts a listener on a collection ordered by v (optionally v >= min); events are read with `events`. */
  listen(name: string, key: string, col: string, min?: number) {
    const db = dbs.get(name)!.db;
    const q = min === undefined ? query(collection(db, col), orderBy("v")) : query(collection(db, col), where("v", ">=", min), orderBy("v"));
    listeners.set(key, collect(q));
    return true;
  },
  listenDoc(name: string, key: string, path: string) {
    listeners.set(key, collect(doc(dbs.get(name)!.db, path)));
    return true;
  },
  /** Waits until a non-cache event satisfies `ids` (comma-joined) and returns the server events so far. */
  async until(key: string, ids: string, ms = 10000) {
    const l = listeners.get(key)!;
    return l.until((e) => e.some((x) => !x.fromCache && (x.ids ? x.ids.join() === ids : JSON.stringify(x.data) === ids)), ms);
  },
  rawEvents(key: string) {
    return listeners.get(key)!.events;
  },
  unlisten(key: string) {
    listeners.get(key)?.unsub();
    listeners.delete(key);
  },
  // firebase/auth in the browser, so the Firestore side sees real ID tokens.
  async signUp(name: string, email: string, password: string) {
    const c = await fa.createUserWithEmailAndPassword(fa.getAuth(dbs.get(name)!.app), email, password);
    return c.user.uid;
  },
  async signIn(name: string, email: string, password: string) {
    return (await fa.signInWithEmailAndPassword(fa.getAuth(dbs.get(name)!.app), email, password)).user.uid;
  },
  async signOut(name: string) {
    await fa.signOut(fa.getAuth(dbs.get(name)!.app));
  },
  async attempt(fn: string, ...args: any[]) {
    try {
      return { ok: await (api as any)[fn](...args) };
    } catch (e: any) {
      return { error: e?.code ?? String(e) };
    }
  },
};

(globalThis as any).wire = api;
(globalThis as any).wireReady = true;
