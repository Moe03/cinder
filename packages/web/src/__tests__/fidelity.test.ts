// Snapshot fidelity against firebase/firestore semantics (firebase-js-sdk View.applyChanges,
// changesFromSnapshot, QueryListener.shouldRaiseEvent, serverTimestamps behaviour):
// docChanges order and indexes, hasPendingWrites / fromCache transitions, the
// serverTimestamps snapshot options, and error callbacks when access is revoked mid-stream.

import { afterEach, describe, expect, test } from "bun:test";
import {
  DocumentSnapshot,
  FirestoreError,
  QuerySnapshot,
  Timestamp,
  collection,
  deleteDoc,
  disableNetwork,
  doc,
  enableNetwork,
  getDocFromCache,
  getDocsFromCache,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from "../index";
import { computeChanges } from "../api";
import type { DocView } from "../client";
import { prng } from "./faultProxy";
import { Env, setup, tick, waitFor } from "./harness";

let env: Env;
afterEach(async () => {
  await env?.cleanup();
});

const ids = (s: QuerySnapshot) => s.docs.map((d) => d.id);
const changes = (s: QuerySnapshot, meta = false) =>
  s.docChanges(meta ? { includeMetadataChanges: true } : {}).map((c) => `${c.type}:${c.doc.id}:${c.oldIndex}:${c.newIndex}`);
const meta = (s: { metadata: { fromCache: boolean; hasPendingWrites: boolean } }) =>
  `${s.metadata.fromCache ? "cache" : "server"}/${s.metadata.hasPendingWrites ? "pending" : "synced"}`;
/** Collapses consecutive repeats. */
const runs = (xs: string[]) => xs.filter((x, i) => i === 0 || xs[i - 1] !== x);

describe("docChanges", () => {
  test("one server batch: removals, then additions, then modifications, indexes replayed like firebase", async () => {
    env = setup();
    for (const [id, n] of [["a", 1], ["b", 2], ["c", 3], ["d", 4]] as const) env.gw.serverSet(`items/${id}`, { n });
    const snaps: QuerySnapshot[] = [];
    onSnapshot(query(collection(env.db, "items"), orderBy("n")), (s) => snaps.push(s));
    await waitFor(() => snaps.length === 1);
    expect(changes(snaps[0])).toEqual(["added:a:-1:0", "added:b:-1:1", "added:c:-1:2", "added:d:-1:3"]);
    env.gw.commit([
      { op: "update", path: "items/c", data: { n: 5 } }, // moves to the end
      { op: "set", path: "items/e", data: { n: 0 } }, // new first
      { op: "delete", path: "items/b" },
      { op: "update", path: "items/d", data: { x: 1 } }, // modified in place
    ]);
    await waitFor(() => snaps.length === 2);
    expect(ids(snaps[1])).toEqual(["e", "a", "d", "c"]);
    // firebase: [removed b 1->-1, added e -1->0, modified d 3->3, modified c 2->3]
    expect(changes(snaps[1])).toEqual(["removed:b:1:-1", "added:e:-1:0", "modified:d:3:3", "modified:c:2:3"]);
  });

  test("limit: a document pushed out by a new first one is removed at the old last index", async () => {
    env = setup();
    env.gw.serverSet("l/a", { n: 2 });
    env.gw.serverSet("l/b", { n: 3 });
    const snaps: QuerySnapshot[] = [];
    onSnapshot(query(collection(env.db, "l"), orderBy("n"), limit(2)), (s) => snaps.push(s));
    await waitFor(() => snaps.length === 1);
    env.gw.serverSet("l/z", { n: 1 });
    await waitFor(() => snaps.length === 2);
    expect(ids(snaps[1])).toEqual(["z", "a"]);
    expect(changes(snaps[1])).toEqual(["removed:b:1:-1", "added:z:-1:0"]);
  });

  test("descending order and ties broken by document id", async () => {
    env = setup();
    for (const id of ["a", "b", "c"]) env.gw.serverSet(`t/${id}`, { n: 1 });
    const snaps: QuerySnapshot[] = [];
    onSnapshot(query(collection(env.db, "t"), orderBy("n", "desc")), (s) => snaps.push(s));
    await waitFor(() => snaps.length === 1);
    expect(ids(snaps[0])).toEqual(["c", "b", "a"]); // __name__ follows the last order's direction
    env.gw.commit([
      { op: "update", path: "t/a", data: { n: 2 } },
      { op: "set", path: "t/bb", data: { n: 1 } },
    ]);
    await waitFor(() => snaps.length === 2);
    expect(ids(snaps[1])).toEqual(["a", "c", "bb", "b"]);
    // Replayed on the old result [c, b, a]: bb goes between c and b (1); then a (old n) leaves 3, enters 0.
    expect(changes(snaps[1])).toEqual(["added:bb:-1:1", "modified:a:3:0"]);
  });

  test("random batches: changes replayed on the previous result rebuild every snapshot (property)", () => {
    const rnd = prng(1234);
    const cmp = (a: DocView, b: DocView) => (a.data!.n as number) - (b.data!.n as number) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const compare = (a: any, b: any) => (a.data.n as number) - (b.data.n as number);
    let prev: DocView[] = [];
    for (let round = 0; round < 300; round++) {
      const map = new Map(prev.map((v) => [v.path, v]));
      for (let k = 0, m = 1 + Math.floor(rnd() * 5); k < m; k++) {
        const path = `p/${Math.floor(rnd() * 12)}`;
        if (rnd() < 0.25) map.delete(path);
        else map.set(path, { path, exists: true, data: { n: Math.floor(rnd() * 6) }, pending: false, fromCache: false, version: round });
      }
      const next = [...map.values()].sort(cmp);
      const out = computeChanges(prev, next, false, compare);
      const cur = prev.map((v) => v.path);
      let lastGroup = 0;
      for (const c of out) {
        const group = c.type === "removed" ? 0 : c.type === "added" ? 1 : 2;
        expect(group).toBeGreaterThanOrEqual(lastGroup);
        lastGroup = group;
        if (c.type !== "added") {
          expect(cur[c.oldIndex]).toBe(c.view.path);
          cur.splice(c.oldIndex, 1);
        }
        if (c.type !== "removed") cur.splice(c.newIndex, 0, c.view.path);
      }
      expect(cur).toEqual(next.map((v) => v.path));
      prev = next;
    }
  });

  test("includeMetadataChanges: the acknowledged write is a 'modified' change only when asked for", async () => {
    env = setup();
    env.gw.serverSet("m/a", { n: 1 });
    const withMeta: QuerySnapshot[] = [];
    const without: QuerySnapshot[] = [];
    const q = query(collection(env.db, "m"), orderBy("n"));
    onSnapshot(q, { includeMetadataChanges: true }, (s) => withMeta.push(s));
    onSnapshot(q, (s) => without.push(s));
    await waitFor(() => without.length === 1 && withMeta.some((s) => !s.metadata.fromCache));
    await setDoc(doc(env.db, "m/b"), { n: 2 });
    await waitFor(() => withMeta.some((s) => s.size === 2 && !s.metadata.hasPendingWrites));
    await tick(30);
    const pend = withMeta.find((s) => s.size === 2 && s.metadata.hasPendingWrites)!;
    const ack = withMeta.find((s) => s.size === 2 && !s.metadata.hasPendingWrites)!;
    expect(changes(pend, true)).toEqual(["added:b:-1:1"]);
    expect(changes(ack, true)).toEqual(["modified:b:1:1"]);
    expect(changes(ack)).toEqual([]);
    expect(() => without[without.length - 1].docChanges({ includeMetadataChanges: true })).toThrow();
    // Without includeMetadataChanges the acknowledgement raises no event at all.
    expect(without.map(meta)).toEqual(["server/synced", "server/pending"]);
  });
});

describe("hasPendingWrites / fromCache transitions", () => {
  test("document listener, online: local write -> pending, ack -> synced (only with includeMetadataChanges)", async () => {
    env = setup();
    env.gw.serverSet("h/a", { v: 0 });
    const all: DocumentSnapshot[] = [];
    const plain: DocumentSnapshot[] = [];
    onSnapshot(doc(env.db, "h/a"), { includeMetadataChanges: true }, (s) => all.push(s));
    onSnapshot(doc(env.db, "h/a"), (s) => plain.push(s));
    await waitFor(() => plain.length === 1);
    await updateDoc(doc(env.db, "h/a"), { v: 1 });
    await waitFor(() => !all[all.length - 1].metadata.hasPendingWrites && all[all.length - 1].data()!.v === 1);
    await tick(30);
    expect(runs(all.map(meta))).toEqual(["server/synced", "server/pending", "server/synced"]);
    expect(plain.map((s) => `${meta(s)}:${s.data()!.v}`)).toEqual(["server/synced:0", "server/pending:1"]);
  });

  test("offline write: cache/synced -> cache/pending -> server/pending -> server/synced", async () => {
    env = setup();
    env.gw.serverSet("h/b", { v: 0 });
    const all: DocumentSnapshot[] = [];
    onSnapshot(doc(env.db, "h/b"), { includeMetadataChanges: true }, (s) => all.push(s));
    await waitFor(() => all.some((s) => !s.metadata.fromCache));
    await disableNetwork(env.db);
    await waitFor(() => all[all.length - 1].metadata.fromCache);
    const w = updateDoc(doc(env.db, "h/b"), { v: 1 });
    await waitFor(() => all[all.length - 1].metadata.hasPendingWrites);
    env.gw.latencyMs = 5;
    await enableNetwork(env.db);
    await w;
    await waitFor(() => !all[all.length - 1].metadata.hasPendingWrites && !all[all.length - 1].metadata.fromCache);
    await tick(30);
    const seq = runs(all.map(meta));
    expect(seq[0]).toBe("server/synced");
    expect(seq.slice(1)).toEqual(["cache/synced", "cache/pending", "server/pending", "server/synced"]);
  });

  test("watch before ack: an update of an unknown doc shows pending, then a metadata-only modified (firebase order)", async () => {
    env = setup();
    env.gw.serverSet("w/b", { on: true, s: 2 });
    env.gw.serverSet("w/c", { on: false, s: 3 });
    const all: QuerySnapshot[] = [];
    onSnapshot(query(collection(env.db, "w"), where("on", "==", true), orderBy("s"), limit(2)), { includeMetadataChanges: true }, (s) => all.push(s));
    await waitFor(() => all.some((s) => !s.metadata.fromCache));
    env.gw.heldAcks = [];
    const w = updateDoc(doc(env.db, "w/c"), { on: true });
    await waitFor(() => all[all.length - 1].size === 2);
    for (const ack of env.gw.heldAcks.splice(0)) ack();
    await w;
    await waitFor(() => !all[all.length - 1].metadata.hasPendingWrites);
    const tail = all.slice(-2).map((s) => `${meta(s)} ${ids(s).join(",")} ${changes(s, true).join(" ")}`);
    expect(tail).toEqual(["server/pending b,c added:c:-1:1", "server/synced b,c modified:c:1:1"]);
  });

  test("set with merge on a document the client never saw shows the merged fields at once (pending)", async () => {
    env = setup();
    env.gw.serverSet("g/b", { on: true, s: 2 });
    const all: QuerySnapshot[] = [];
    onSnapshot(query(collection(env.db, "g"), where("on", "==", true), orderBy("s")), { includeMetadataChanges: true }, (s) => all.push(s));
    await waitFor(() => all.some((s) => !s.metadata.fromCache));
    env.gw.heldAcks = [];
    const w = setDoc(doc(env.db, "g/x"), { on: true, s: 9 }, { merge: true });
    await waitFor(() => all[all.length - 1].size === 2);
    expect(`${meta(all[all.length - 1])} ${ids(all[all.length - 1])}`).toBe("server/pending b,x");
    for (const ack of env.gw.heldAcks.splice(0)) ack();
    await w;
    await waitFor(() => !all[all.length - 1].metadata.hasPendingWrites);
    expect(all[all.length - 1].docs.map((d) => d.data())).toEqual([{ on: true, s: 2 }, { on: true, s: 9 }]);
  });

  test("a deleted (missing) document never reports hasPendingWrites", async () => {
    env = setup();
    env.gw.serverSet("m/a", { v: 1 });
    const all: DocumentSnapshot[] = [];
    onSnapshot(doc(env.db, "m/a"), { includeMetadataChanges: true }, (s) => all.push(s));
    await waitFor(() => all.some((s) => !s.metadata.fromCache));
    await deleteDoc(doc(env.db, "m/a"));
    await tick(30);
    expect(all.filter((s) => !s.exists()).map(meta)).toEqual(["server/synced"]);
  });

  test("query listener: a rejected write rolls back with a pending -> synced transition and the old data", async () => {
    env = setup();
    env.gw.serverSet("r/a", { n: 1 });
    env.gw.denyWrite = (p) => p === "r/b";
    const all: QuerySnapshot[] = [];
    onSnapshot(query(collection(env.db, "r")), { includeMetadataChanges: true }, (s) => all.push(s));
    await waitFor(() => all.some((s) => !s.metadata.fromCache));
    await expect(setDoc(doc(env.db, "r/b"), { n: 2 })).rejects.toMatchObject({ code: "permission-denied" });
    await waitFor(() => all[all.length - 1].size === 1 && !all[all.length - 1].metadata.hasPendingWrites);
    expect(runs(all.map((s) => `${meta(s)}:${s.size}`)).slice(-2)).toEqual(["server/pending:2", "server/synced:1"]);
    expect(changes(all[all.length - 1])).toEqual(["removed:b:1:-1"]);
  });
});

describe("serverTimestamps snapshot option", () => {
  test("none (default) / estimate / previous while pending, then the server value in every mode", async () => {
    env = setup();
    const before = new Timestamp(1_600_000_000, 0);
    env.gw.serverSet("st/a", { at: before, nested: { at: before } });
    const snaps: DocumentSnapshot[] = [];
    onSnapshot(doc(env.db, "st/a"), { includeMetadataChanges: true }, (s) => snaps.push(s));
    await waitFor(() => snaps.some((s) => !s.metadata.fromCache));
    env.gw.latencyMs = 30;
    const t0 = Date.now();
    const w = updateDoc(doc(env.db, "st/a"), { at: serverTimestamp(), "nested.at": serverTimestamp(), fresh: serverTimestamp() });
    await waitFor(() => snaps[snaps.length - 1].metadata.hasPendingWrites);
    const p = snaps[snaps.length - 1];
    expect(p.data()).toEqual({ at: null, nested: { at: null }, fresh: null });
    expect(p.data({ serverTimestamps: "none" })!.at).toBeNull();
    const est = p.data({ serverTimestamps: "estimate" })!;
    expect(est.at).toBeInstanceOf(Timestamp);
    expect(Math.abs(est.at.toMillis() - t0)).toBeLessThan(1000);
    expect(est.nested.at).toBeInstanceOf(Timestamp);
    const prev = p.data({ serverTimestamps: "previous" })!;
    expect(prev.at.isEqual(before)).toBe(true);
    expect(prev.nested.at.isEqual(before)).toBe(true);
    expect(prev.fresh).toBeNull(); // no previous value
    expect(p.get("at")).toBeNull();
    expect(p.get("nested.at", { serverTimestamps: "previous" }).isEqual(before)).toBe(true);
    expect(p.get("at", { serverTimestamps: "estimate" })).toBeInstanceOf(Timestamp);

    await w;
    await waitFor(() => !snaps[snaps.length - 1].metadata.hasPendingWrites);
    const done = snaps[snaps.length - 1];
    for (const mode of [undefined, "none", "estimate", "previous"] as const) {
      const d = done.data(mode ? { serverTimestamps: mode } : {})!;
      expect(d.at).toBeInstanceOf(Timestamp);
      expect(d.at.isEqual(before)).toBe(false);
      expect(d.fresh).toBeInstanceOf(Timestamp);
    }
  });

  test("two pending server timestamps on one field: 'previous' is the last server value", async () => {
    env = setup();
    const before = new Timestamp(1_500_000_000, 0);
    env.gw.serverSet("st/b", { at: before });
    const snaps: DocumentSnapshot[] = [];
    onSnapshot(doc(env.db, "st/b"), (s) => snaps.push(s));
    await waitFor(() => snaps.length === 1);
    await disableNetwork(env.db);
    updateDoc(doc(env.db, "st/b"), { at: serverTimestamp() }).catch(() => {});
    updateDoc(doc(env.db, "st/b"), { at: serverTimestamp() }).catch(() => {});
    const cached = await getDocFromCache(doc(env.db, "st/b"));
    expect(cached.metadata.hasPendingWrites).toBe(true);
    expect(cached.data({ serverTimestamps: "previous" })!.at.isEqual(before)).toBe(true);
    expect(cached.data()!.at).toBeNull();
    await enableNetwork(env.db);
  });
});

describe("access revoked mid-stream", () => {
  test("doc and query listeners get permission-denied once, stop, and the target is not served from cache", async () => {
    env = setup();
    env.gw.serverSet("acl/a", { v: 1 });
    env.gw.serverSet("other/x", { v: 1 });
    const docSnaps: DocumentSnapshot[] = [];
    const qSnaps: QuerySnapshot[] = [];
    const otherSnaps: DocumentSnapshot[] = [];
    const errors: FirestoreError[] = [];
    let completed = 0;
    onSnapshot(doc(env.db, "acl/a"), { next: (s) => docSnaps.push(s), error: (e) => errors.push(e), complete: () => completed++ });
    onSnapshot(doc(env.db, "acl/a"), (s) => docSnaps.push(s), (e) => errors.push(e)); // shares the target
    onSnapshot(query(collection(env.db, "acl"), where("v", ">", 0)), (s) => qSnaps.push(s), (e) => errors.push(e));
    onSnapshot(doc(env.db, "other/x"), (s) => otherSnaps.push(s));
    await waitFor(() => docSnaps.length === 2 && qSnaps.length === 1 && otherSnaps.length === 1);

    env.gw.denyRead = (p) => p.startsWith("acl");
    expect(env.gw.revoke((s) => (s.path ?? s.parent ?? "").startsWith("acl"))).toBe(2);
    await waitFor(() => errors.length === 3);
    for (const e of errors) {
      expect(e).toBeInstanceOf(FirestoreError);
      expect(e.code).toBe("permission-denied");
      expect(e.name).toBe("FirebaseError");
    }
    expect(completed).toBe(0);

    // No more events after the error, even when data changes.
    env.gw.serverSet("acl/a", { v: 2 });
    env.gw.serverSet("other/x", { v: 2 });
    await waitFor(() => otherSnaps.length === 2);
    await tick(30);
    expect(docSnaps.length).toBe(2);
    expect(qSnaps.length).toBe(1);
    expect(errors.length).toBe(3);
    await expect(getDocFromCache(doc(env.db, "acl/a"))).rejects.toMatchObject({ code: "unavailable" });
    await expect(getDocsFromCache(query(collection(env.db, "acl"), where("v", ">", 0)))).rejects.toMatchObject({ code: "unavailable" });

    // A new listener while still denied fails at once; after access is restored it works.
    const again: string[] = [];
    onSnapshot(doc(env.db, "acl/a"), () => again.push("snap"), (e) => again.push(e.code));
    await waitFor(() => again.length === 1);
    expect(again).toEqual(["permission-denied"]);
    env.gw.denyRead = () => false;
    const back: DocumentSnapshot[] = [];
    onSnapshot(doc(env.db, "acl/a"), (s) => back.push(s));
    await waitFor(() => back.some((s) => !s.metadata.fromCache && s.data()?.v === 2));
  });

  test("a listener without an error callback logs instead of throwing", async () => {
    env = setup();
    env.gw.serverSet("acl2/a", { v: 1 });
    const seen: DocumentSnapshot[] = [];
    const logged: unknown[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void logged.push(a);
    try {
      onSnapshot(doc(env.db, "acl2/a"), (s) => seen.push(s));
      await waitFor(() => seen.length === 1);
      env.gw.revoke((s) => s.path === "acl2/a");
      await waitFor(() => logged.length === 1);
    } finally {
      console.error = orig;
    }
  });
});
