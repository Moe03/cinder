// The web SDK scenario corpus, shared by the Node (gRPC) test and the browser (WebChannel) test: each scenario
// records what the SDK returned, and a run is compared between the emulator and cinder.
import {
  getFirestore,
  connectFirestoreEmulator,
  doc,
  collection,
  collectionGroup,
  setDoc,
  getDoc,
  getDocs,
  addDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  limit,
  limitToLast,
  startAfter,
  endBefore,
  or,
  and,
  writeBatch,
  runTransaction,
  onSnapshot,
  increment,
  serverTimestamp,
  arrayUnion,
  arrayRemove,
  deleteField,
  getCountFromServer,
  getAggregateFromServer,
  sum,
  average,
  count,
  disableNetwork,
  enableNetwork,
  terminate,
  Timestamp,
  GeoPoint,
  Bytes,
  documentId,
  type Firestore,
} from "firebase/firestore";

export function norm(v: any): any {
  if (v instanceof Timestamp) return "<timestamp>";
  if (v instanceof GeoPoint) return { geo: [v.latitude, v.longitude] };
  if (v instanceof Bytes) return { bytes: v.toBase64() };
  if (v && typeof v === "object" && v.constructor?.name === "DocumentReference") return { ref: v.path };
  if (Array.isArray(v)) return v.map(norm);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])]));
  if (typeof v === "number" && Number.isNaN(v)) return "NaN";
  return v;
}

const snapIds = (s: any) => s.docs.map((d: any) => d.id);

export type Rec = (label: string, v: unknown) => void;
export type Scenario = (db: Firestore, rec: Rec, p: string) => Promise<void>;

async function attempt(rec: Rec, label: string, fn: () => Promise<unknown>) {
  try {
    rec(label, await fn());
  } catch (e: any) {
    rec(label, { error: e?.code ?? String(e) });
  }
}

/** Collects snapshot events from a listener. */
export function collect(target: any) {
  const events: any[] = [];
  const waiters: (() => void)[] = [];
  const unsub = onSnapshot(target, { includeMetadataChanges: false }, (s: any) => {
    if (s.metadata?.hasPendingWrites) return;
    if (Array.isArray(s.docs)) {
      events.push({ ids: snapIds(s), changes: s.docChanges().map((c: any) => [c.type, c.doc.id, c.oldIndex, c.newIndex]), fromCache: s.metadata.fromCache });
    } else events.push({ exists: s.exists(), data: s.exists() ? norm(s.data()) : null, fromCache: s.metadata.fromCache });
    waiters.splice(0).forEach((w) => w());
  });
  return {
    events,
    async until(pred: (e: any[]) => boolean, ms = 8000) {
      const end = Date.now() + ms;
      while (!pred(events) && Date.now() < end) await new Promise<void>((r) => (waiters.push(r), setTimeout(r, 100)));
      return events.filter((e) => !e.fromCache).map(({ fromCache, ...x }) => x);
    },
    unsub,
  };
}

export const scenarios: Record<string, Scenario> = {
  async crud(db, rec, p) {
    const ref = doc(db, `${p}_c/a`);
    await setDoc(ref, { s: "x", n: 1, f: 1.5, b: true, nul: null, arr: [1, "a", { m: 1 }], map: { deep: { x: 1 } }, ts: Timestamp.fromMillis(1700000000123), geo: new GeoPoint(1, 2), bytes: Bytes.fromUint8Array(new Uint8Array([0, 1, 255])), ref: doc(db, `${p}_c/b`), "dotted.key": 1 });
    rec("get", norm((await getDoc(ref)).data()));
    await updateDoc(ref, { n: increment(5), "map.deep.y": 2, arr: arrayUnion("z"), b: deleteField(), at: serverTimestamp() });
    const s = await getDoc(ref);
    rec("updated", norm(s.data()));
    rec("at is Timestamp", s.get("at") instanceof Timestamp);
    await updateDoc(ref, { arr: arrayRemove(1) });
    rec("arrayRemove", norm((await getDoc(ref)).get("arr")));
    await setDoc(ref, { extra: 1, map: { deep: { z: 3 } } }, { merge: true });
    rec("merged", norm((await getDoc(ref)).data()));
    await attempt(rec, "update missing", () => updateDoc(doc(db, `${p}_c/missing`), { a: 1 }));
    const added = await addDoc(collection(db, `${p}_c`), { auto: true });
    rec("auto id length", added.id.length);
    await deleteDoc(ref);
    rec("deleted", (await getDoc(ref)).exists());
  },
  async queries(db, rec, p) {
    const col = collection(db, `${p}_q`);
    const batch = writeBatch(db);
    for (let i = 0; i < 12; i++) batch.set(doc(col, `d${String(i).padStart(2, "0")}`), { i, even: i % 2 === 0, tags: [`t${i % 3}`], name: `n${11 - i}`, grp: i < 6 ? "a" : "b" });
    await batch.commit();
    rec("==", snapIds(await getDocs(query(col, where("even", "==", true)))));
    rec("range+order", snapIds(await getDocs(query(col, where("i", ">=", 3), where("i", "<", 8), orderBy("i", "desc")))));
    rec("in", snapIds(await getDocs(query(col, where("i", "in", [1, 4, 9])))));
    rec("not-in", snapIds(await getDocs(query(col, where("i", "not-in", [0, 1, 2, 3, 4, 5, 6]), orderBy("i")))));
    rec("array-contains", snapIds(await getDocs(query(col, where("tags", "array-contains", "t1")))));
    rec("array-contains-any", snapIds(await getDocs(query(col, where("tags", "array-contains-any", ["t0", "t2"])))));
    rec("or", snapIds(await getDocs(query(col, or(where("i", "==", 1), and(where("grp", "==", "b"), where("even", "==", true)))))));
    rec("orderBy name limit", snapIds(await getDocs(query(col, orderBy("name"), limit(3)))));
    rec("limitToLast", snapIds(await getDocs(query(col, orderBy("i"), limitToLast(2)))));
    const first = await getDocs(query(col, orderBy("i"), limit(4)));
    rec("startAfter snapshot", snapIds(await getDocs(query(col, orderBy("i"), startAfter(first.docs[3]), limit(3)))));
    rec("endBefore", snapIds(await getDocs(query(col, orderBy("i"), endBefore(3)))));
    rec("documentId", snapIds(await getDocs(query(col, where(documentId(), ">", "d09")))));
    rec("count", (await getCountFromServer(query(col, where("grp", "==", "a")))).data());
    rec("aggregate", (await getAggregateFromServer(col, { n: count(), s: sum("i"), a: average("i") })).data());
    await setDoc(doc(db, `${p}_q/d00/sub_${p}/x`), { i: 100 });
    await setDoc(doc(db, `${p}_other/y/sub_${p}/z`), { i: 101 });
    rec("collectionGroup", snapIds(await getDocs(query(collectionGroup(db, `sub_${p}`), orderBy("i")))));
  },
  async transactions(db, rec, p) {
    const ref = doc(db, `${p}_t/counter`);
    await setDoc(ref, { n: 0 });
    await Promise.all(
      Array.from({ length: 5 }, () =>
        runTransaction(db, async (tx) => {
          const s = await tx.get(ref);
          tx.update(ref, { n: (s.get("n") as number) + 1 });
        })
      )
    );
    rec("n after 5 concurrent tx", (await getDoc(ref)).get("n"));
    const r = await runTransaction(db, async (tx) => {
      const missing = await tx.get(doc(db, `${p}_t/missing`));
      tx.set(doc(db, `${p}_t/created`), { from: missing.exists() });
      return "ok";
    });
    rec("tx result", r);
    rec("tx created", norm((await getDoc(doc(db, `${p}_t/created`))).data()));
    await attempt(rec, "tx throws", () =>
      runTransaction(db, async (tx) => {
        tx.set(doc(db, `${p}_t/never`), { a: 1 });
        throw Object.assign(new Error("boom"), { code: "user" });
      })
    );
    rec("never written", (await getDoc(doc(db, `${p}_t/never`))).exists());
  },
  async listeners(db, rec, p) {
    const col = collection(db, `${p}_l`);
    await setDoc(doc(col, "a"), { v: 1 });
    const q = collect(query(col, orderBy("v")));
    const d = collect(doc(col, "a"));
    rec("initial query", (await q.until((e) => e.some((x) => !x.fromCache && x.ids.length === 1)))[0]);
    await setDoc(doc(col, "b"), { v: 2 });
    await updateDoc(doc(col, "a"), { v: 3 });
    await deleteDoc(doc(col, "b"));
    const evs = await q.until((e) => e.some((x) => x.ids.join() === "a" && x.changes.some((c: any) => c[0] === "removed")));
    rec("final query ids", evs[evs.length - 1].ids);
    const dev = await d.until((e) => e.some((x) => x.data?.v === 3));
    rec("doc last", dev[dev.length - 1]);
    // Resume: go offline, change things through another path, come back; the SDK resumes with its token.
    await disableNetwork(db);
    q.events.length = 0;
    await enableNetwork(db);
    const after = await q.until((e) => e.some((x) => !x.fromCache));
    rec("after resume ids", after[after.length - 1]?.ids);
    q.unsub();
    d.unsub();
  },
};

/** Changes made while a client is offline, by a second client, then the first resumes. */
export async function resumeScenario(db: Firestore, other: Firestore, rec: Rec, p: string) {
  const col = collection(db, `${p}_r`);
  for (const id of ["a", "b", "c"]) await setDoc(doc(col, id), { v: id });
  const q = collect(query(col));
  await q.until((e) => e.some((x) => !x.fromCache && x.ids.length === 3));
  await disableNetwork(db);
  await deleteDoc(doc(other, `${p}_r/b`));
  await setDoc(doc(other, `${p}_r/d`), { v: "d" });
  await updateDoc(doc(other, `${p}_r/a`), { v: "a2" });
  await enableNetwork(db);
  const evs = await q.until((e) => e.some((x) => !x.fromCache && x.ids.join() === "a,c,d"));
  rec("resumed ids", evs[evs.length - 1]?.ids);
  rec("resumed a", norm((await getDoc(doc(db, `${p}_r/a`))).data()));
  q.unsub();
}
