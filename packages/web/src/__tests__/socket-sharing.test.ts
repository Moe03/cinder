// One socket per Firestore instance shared by every listener, de-duplicated server subscriptions, the heartbeat in
// throttled background tabs, and the optional hidden-tab pause (hiddenPauseMs).

import { afterEach, describe, expect, test } from "bun:test";
import { collection, doc, getDoc, onSnapshot, orderBy, query, setDoc, where } from "../index";
import { setup, tick, waitFor, type Env } from "./harness";

let env: Env | null = null;
afterEach(async () => {
  await env?.cleanup();
  env = null;
});

describe("one socket per tab", () => {
  test("every listener of a Firestore instance shares one socket; identical listeners share one subscription", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("agents/a", { n: 1 });
    gw.serverSet("agents/a/threads/c1", { lt: 1, st: "open" });
    const unsubs: Array<() => void> = [];
    const seen: number[] = [];
    // A typical page: the same doc from five components, two docs, and one list query three times.
    for (let i = 0; i < 5; i++) unsubs.push(onSnapshot(doc(db, "agents/a"), () => seen.push(1)));
    unsubs.push(onSnapshot(doc(db, "users/u"), () => {}));
    const q = () => query(collection(db, "agents/a/threads"), where("st", "==", "open"), orderBy("lt", "desc"));
    for (let i = 0; i < 3; i++) unsubs.push(onSnapshot(q(), () => seen.push(2)));
    await waitFor(() => seen.filter((x) => x === 1).length === 5 && seen.filter((x) => x === 2).length === 3);
    expect(gw.connectAttempts).toBe(1);
    expect(gw.sockets.size).toBe(1);
    expect(gw.messages("hello").length).toBe(1);
    // 9 listeners -> 3 server subscriptions.
    expect(gw.messages("sub").length).toBe(3);
    // Reads and writes ride the same socket.
    await getDoc(doc(db, "agents/b"));
    await setDoc(doc(db, "agents/a"), { n: 2 });
    expect(gw.connectAttempts).toBe(1);
    // Ref-counted: the subscription ends only with its last listener.
    for (let i = 0; i < 4; i++) unsubs[i]();
    await tick(10);
    expect(gw.messages("unsub").length).toBe(0);
    unsubs[4]();
    await waitFor(() => gw.messages("unsub").length === 1);
    for (const u of unsubs.slice(5)) u();
    await waitFor(() => gw.messages("unsub").length === 3);
  });

  test("each database (and each signed-in app) gets its own single socket", async () => {
    env = setup();
    const { db, gw, newDb } = env;
    const eu = newDb("eu-data");
    const got: string[] = [];
    onSnapshot(doc(db, "x/1"), () => got.push("na"));
    onSnapshot(doc(db, "x/2"), () => got.push("na"));
    onSnapshot(doc(eu, "x/1"), () => got.push("eu"));
    onSnapshot(doc(eu, "x/3"), () => got.push("eu"));
    await waitFor(() => got.length === 4);
    expect(gw.connectAttempts).toBe(2);
  });
});

/** Captures the heartbeat interval callback so a test can run its ticks late, like a throttled background tab. */
function captureHeartbeat(ms: number) {
  const realSetInterval = globalThis.setInterval;
  const realNow = Date.now;
  let offset = 0;
  let fn: (() => void) | null = null;
  (globalThis as any).setInterval = (cb: () => void, every: number, ...rest: unknown[]) => {
    if (every === ms) {
      fn = cb;
      return realSetInterval(() => {}, 1 << 30);
    }
    return realSetInterval(cb, every, ...(rest as []));
  };
  Date.now = () => realNow() + offset;
  return {
    tick(advanceMs: number) {
      offset += advanceMs;
      fn?.();
    },
    restore() {
      globalThis.setInterval = realSetInterval;
      Date.now = realNow;
    },
  };
}

describe("heartbeat", () => {
  test("late ticks (throttled background tab) do not recycle a healthy socket", async () => {
    const hb = captureHeartbeat(7777);
    try {
      env = setup({ heartbeatMs: 7777 });
      const { db, gw } = env;
      onSnapshot(doc(db, "h/1"), () => {});
      await waitFor(() => gw.messages("sub").length === 1);
      // Chrome runs a hidden tab's timers once a minute: every tick is ~60 s after the last.
      for (let i = 0; i < 5; i++) {
        const pings = gw.messages("ping").length;
        hb.tick(60_000);
        await waitFor(() => gw.messages("ping").length === pings + 1, 500, "ping sent");
        await tick(5); // the pong arrives at once, between ticks
      }
      expect(gw.connectAttempts).toBe(1);
    } finally {
      hb.restore();
    }
  });

  test("no ping while traffic flows; a ping unanswered for one interval recycles the socket", async () => {
    const hb = captureHeartbeat(7777);
    try {
      env = setup({ heartbeatMs: 7777 });
      const { db, gw } = env;
      const seen: unknown[] = [];
      onSnapshot(doc(db, "h/2"), (s) => seen.push(s.data()));
      await waitFor(() => seen.length === 1);
      hb.tick(1000);
      expect(gw.messages("ping").length).toBe(0); // heard from the server 1 s ago
      gw.silent = true;
      hb.tick(8000);
      await tick(5);
      expect(gw.messages("ping").length).toBe(1);
      hb.tick(4000);
      expect(gw.connectAttempts).toBe(1); // unanswered, but not for a whole interval yet
      hb.tick(4000);
      gw.silent = false;
      await waitFor(() => gw.connectAttempts === 2, 1000, "reconnect");
      gw.serverSet("h/2", { after: true });
      await waitFor(() => seen.some((d: any) => d?.after));
    } finally {
      hb.restore();
    }
  });
});

/** A minimal page: window + document with a settable visibilityState. */
function fakePage() {
  const g = globalThis as any;
  const prevWindow = g.window;
  const prevDocument = g.document;
  const docListeners = new Map<string, Set<() => void>>();
  const document = {
    visibilityState: "visible",
    addEventListener: (t: string, l: () => void) => (docListeners.get(t) ?? docListeners.set(t, new Set()).get(t)!).add(l),
    removeEventListener: (t: string, l: () => void) => docListeners.get(t)?.delete(l),
  };
  g.document = document;
  g.window = { document, addEventListener: () => {}, removeEventListener: () => {} };
  return {
    set(state: "visible" | "hidden") {
      document.visibilityState = state;
      for (const l of [...(docListeners.get("visibilitychange") ?? [])]) l();
    },
    restore() {
      g.window = prevWindow;
      g.document = prevDocument;
    },
  };
}

describe("hidden-tab pause (hiddenPauseMs)", () => {
  let page: ReturnType<typeof fakePage> | null = null;
  afterEach(() => {
    page?.restore();
    page = null;
  });

  test("off by default: a hidden page keeps its socket", async () => {
    page = fakePage();
    env = setup();
    const { db, gw } = env;
    onSnapshot(doc(db, "p/0"), () => {});
    await waitFor(() => gw.sockets.size === 1);
    page.set("hidden");
    await tick(60);
    expect(gw.sockets.size).toBe(1);
  });

  for (const resume of [true, false]) {
    test(`closes while hidden, catches up on return with no lost update and no flicker (${resume ? "session resumed" : "fresh snapshots"})`, async () => {
      page = fakePage();
      env = setup({ hiddenPauseMs: 30 });
      const { db, gw } = env;
      gw.serverSet("p/1", { v: 1 });
      gw.serverSet("col/a", { k: 1 });
      gw.serverSet("col/b", { k: 2 });
      const docSeen: unknown[] = [];
      const metaSeen: Array<{ v: unknown; fromCache: boolean }> = [];
      const qSeen: string[][] = [];
      onSnapshot(doc(db, "p/1"), (s) => docSeen.push(s.data()));
      onSnapshot(doc(db, "p/1"), { includeMetadataChanges: true }, (s) => metaSeen.push({ v: s.data()?.v, fromCache: s.metadata.fromCache }));
      onSnapshot(query(collection(db, "col"), orderBy("k")), (s) => qSeen.push(s.docs.map((d) => d.id)));
      await waitFor(() => docSeen.length === 1 && qSeen.length === 1);
      page.set("hidden");
      await waitFor(() => gw.sockets.size === 0, 1000, "socket closed while hidden");
      // Changes while away.
      gw.serverSet("p/1", { v: 2 });
      gw.serverSet("p/1", { v: 3 });
      gw.serverDelete("col/a");
      gw.serverSet("col/c", { k: 3 });
      if (!resume) gw.sessions.clear();
      await tick(20);
      expect(gw.connectAttempts).toBe(1); // stays closed
      page.set("visible");
      await waitFor(() => (docSeen.at(-1) as any)?.v === 3 && qSeen.at(-1)?.join() === "b,c", 1000, "caught up");
      await tick(20);
      // A resumed session replays each missed version in order; fresh snapshots jump to the latest. Never backwards,
      // never an empty or missing state in between.
      expect(docSeen).toEqual(resume ? [{ v: 1 }, { v: 2 }, { v: 3 }] : [{ v: 1 }, { v: 3 }]);
      expect(qSeen).toEqual(resume ? [["a", "b"], ["b"], ["b", "c"]] : [["a", "b"], ["b", "c"]]);
      // Metadata listeners see fromCache while away, then the server state.
      expect(metaSeen[0]).toEqual({ v: 1, fromCache: false });
      expect(metaSeen.at(-1)).toEqual({ v: 3, fromCache: false });
      expect(metaSeen.some((m) => m.fromCache && m.v === 1)).toBe(true);
      expect(gw.connectAttempts).toBe(2);
      // And it keeps receiving.
      gw.serverSet("p/1", { v: 4 });
      await waitFor(() => (docSeen.at(-1) as any)?.v === 4);
    });
  }

  test("an unacknowledged write keeps the socket open while hidden", async () => {
    page = fakePage();
    env = setup({ hiddenPauseMs: 20 });
    const { db, gw } = env;
    onSnapshot(doc(db, "w/1"), () => {});
    await waitFor(() => gw.sockets.size === 1);
    gw.heldAcks = [];
    const p = setDoc(doc(db, "w/1"), { a: 1 });
    await waitFor(() => gw.heldAcks!.length === 1);
    page.set("hidden");
    await tick(80);
    expect(gw.sockets.size).toBe(1);
    const acks = gw.heldAcks;
    gw.heldAcks = null;
    acks.forEach((f) => f());
    await p;
    await waitFor(() => gw.sockets.size === 0, 1000, "closes once the write is acknowledged");
  });

  test("a read or write while paused reconnects and goes to the server, not to the stale cache", async () => {
    page = fakePage();
    env = setup({ hiddenPauseMs: 20 });
    const { db, gw } = env;
    gw.serverSet("r/1", { v: 1 });
    const seen: unknown[] = [];
    onSnapshot(doc(db, "r/1"), (s) => seen.push(s.data()));
    await waitFor(() => seen.length === 1);
    page.set("hidden");
    await waitFor(() => gw.sockets.size === 0);
    gw.serverSet("r/1", { v: 2 });
    expect((await getDoc(doc(db, "r/1"))).data()).toEqual({ v: 2 });
    expect(gw.connectAttempts).toBe(2);
    await setDoc(doc(db, "r/2"), { w: 1 });
    expect(gw.read("r/2")).toEqual({ w: 1 });
    // Idle again while still hidden: it pauses again.
    await waitFor(() => gw.sockets.size === 0, 1000, "paused again");
    page.set("visible");
    await waitFor(() => gw.sockets.size === 1);
  });

  test("a page loaded in a background tab pauses too, and the network coming back does not wake it", async () => {
    page = fakePage();
    page.set("hidden");
    env = setup({ hiddenPauseMs: 20 });
    const { db, gw } = env;
    const seen: unknown[] = [];
    onSnapshot(doc(db, "b/1"), (s) => seen.push(s));
    await waitFor(() => seen.length === 1);
    await waitFor(() => gw.sockets.size === 0);
    await tick(40);
    expect(gw.connectAttempts).toBe(1);
  });
});
