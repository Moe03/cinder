import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { collection, doc, getFirestore, orderBy, query, where } from "@cinderdb/web";
import { Env, setup, waitFor } from "@cinderdb/web/__tests__/harness";
import {
  useCollection,
  useCollectionData,
  useCollectionDataOnce,
  useCollectionOnce,
  useDocument,
  useDocumentData,
  useDocumentDataOnce,
  useDocumentOnce,
} from "../index";

let createRoot: typeof import("react-dom/client").createRoot;
let dom: JSDOM;

beforeAll(async () => {
  dom = new JSDOM("<!doctype html><html><body></body></html>");
  const g = globalThis as any;
  g.window = dom.window;
  g.document = dom.window.document;
  g.navigator = dom.window.navigator;
  g.HTMLElement = dom.window.HTMLElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  createRoot = (await import("react-dom/client")).createRoot;
});

let env: Env;
let unmount: (() => void) | null = null;
afterEach(async () => {
  if (unmount) await React.act(async () => unmount!());
  unmount = null;
  await env?.cleanup();
});

/** Renders a component that runs `hook` and records each render's result. */
async function renderHook<R>(hook: (props: any) => R, initialProps: any = {}) {
  const results: R[] = [];
  let setProps: (p: any) => void = () => {};
  function Probe() {
    const [props, set] = React.useState(initialProps);
    setProps = set;
    results.push(hook(props));
    return null;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  await React.act(async () => root.render(<Probe />));
  unmount = () => root.unmount();
  return {
    results,
    get current() {
      return results[results.length - 1];
    },
    async rerender(p: any) {
      await React.act(async () => setProps(p));
    },
    /** Lets microtasks/timers run inside act until cond holds (fails fast). */
    async until(cond: () => boolean, timeoutMs = 1000) {
      const start = Date.now();
      while (!cond()) {
        if (Date.now() - start > timeoutMs) throw new Error("renderHook.until timed out");
        await React.act(async () => {
          await new Promise((r) => setTimeout(r, 3));
        });
      }
    },
  };
}

describe("react-firebase-hooks compatible hooks", () => {
  test("useCollection: [undefined, true, undefined] -> snapshot, live updates, inline query reused", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("tools/t1", { userId: "u", updatedAt: 1 });
    const h = await renderHook(() =>
      // a brand-new query object every render, like many apps do
      useCollection(query(collection(db, "tools"), where("userId", "==", "u"), orderBy("updatedAt", "desc")))
    );
    expect(h.results[0]).toEqual([undefined, true, undefined]);
    await h.until(() => !!h.current[0]);
    expect(h.current[1]).toBe(false);
    expect(h.current[0]!.docs.map((d) => d.id)).toEqual(["t1"]);
    gw.serverSet("tools/t2", { userId: "u", updatedAt: 2 });
    await h.until(() => h.current[0]!.size === 2);
    expect(h.current[0]!.docs.map((d) => d.id)).toEqual(["t2", "t1"]);
    expect(gw.messages("sub").length).toBe(1); // re-renders did not resubscribe
  });

  test("useCollection with a null query returns [undefined, false, undefined]", async () => {
    env = setup();
    const h = await renderHook(() => useCollection(null));
    await h.until(() => h.current[1] === false);
    expect(h.current).toEqual([undefined, false, undefined]);
  });

  test("useCollection resets to loading when the query really changes", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("p/1", { owner: "a" });
    gw.serverSet("p/2", { owner: "b" });
    const h = await renderHook((p: { owner: string }) => useCollection(query(collection(db, "p"), where("owner", "==", p.owner))), { owner: "a" });
    await h.until(() => !!h.current[0]);
    expect(h.current[0]!.docs[0].id).toBe("1");
    await h.rerender({ owner: "b" });
    await h.until(() => h.current[0]?.docs[0]?.id === "2");
    expect(h.results.some((r, i) => i > 0 && r[1] === true && r[0] === undefined)).toBe(true);
    await waitFor(() => gw.messages("unsub").length === 1);
  });

  test("useCollection surfaces errors", async () => {
    env = setup();
    env.gw.denyRead = () => true;
    const h = await renderHook(() => useDocument(doc(env.db, "secret/x")));
    await h.until(() => !!h.current[2]);
    expect(h.current[0]).toBeUndefined();
    expect(h.current[1]).toBe(false);
    expect(h.current[2]!.code).toBe("permission-denied");
  });

  test("useDocument with snapshotListenOptions and useDocumentData", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("projects/a1", { name: "Agent" });
    const h = await renderHook(() => {
      const a = useDocument(doc(db, "projects/a1"), { snapshotListenOptions: { includeMetadataChanges: true } });
      const b = useDocumentData(doc(db, "projects/a1"));
      return [a, b] as const;
    });
    await h.until(() => !!h.current[0][0] && !!h.current[1][0]);
    expect(h.current[0][0]!.data()).toEqual({ name: "Agent" });
    expect(h.current[1][0]).toEqual({ name: "Agent" });
    expect(h.current[1][3]!.id).toBe("a1");
    gw.serverSet("projects/a1", { name: "Renamed" });
    await h.until(() => h.current[1][0]?.name === "Renamed");
    expect(h.current[0][0]!.data()!.name).toBe("Renamed");
  });

  test("useCollectionData and initialValue", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("m/1", { v: 1 });
    const h = await renderHook(() => useCollectionData(query(collection(db, "m")), { initialValue: [] as any[] }));
    expect(h.results[0][0]).toEqual([]);
    await h.until(() => (h.current[0] ?? []).length === 1);
    expect(h.current[0]).toEqual([{ v: 1 }]);
    expect(h.current[3]!.size).toBe(1);
  });

  test("useCollectionOnce and useCollectionDataOnce load once and reload on demand", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("once/1", { v: 1 });
    const h = await renderHook(() => {
      const a = useCollectionOnce(query(collection(db, "once")));
      const b = useCollectionDataOnce(query(collection(db, "once")));
      return [a, b] as const;
    });
    await h.until(() => !!h.current[0][0] && !!h.current[1][0]);
    expect(h.current[0][0]!.size).toBe(1);
    expect(h.current[1][0]).toEqual([{ v: 1 }]);
    gw.serverSet("once/2", { v: 2 });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.current[0][0]!.size).toBe(1); // not live
    await React.act(async () => {
      await h.current[0][3]();
    });
    expect(h.current[0][0]!.size).toBe(2);
    expect(gw.messages("sub").length).toBe(0);
  });

  test("useDocumentOnce and useDocumentDataOnce with getOptions", async () => {
    env = setup();
    const { db, gw } = env;
    gw.serverSet("d/1", { v: 1 });
    const h = await renderHook(() => {
      const a = useDocumentOnce(doc(db, "d/1"), { getOptions: { source: "server" } });
      const b = useDocumentDataOnce(doc(db, "d/1"));
      return [a, b] as const;
    });
    await h.until(() => !!h.current[0][0] && !!h.current[1][0]);
    expect(h.current[0][0]!.data()).toEqual({ v: 1 });
    expect(h.current[1][0]).toEqual({ v: 1 });
    expect(typeof h.current[0][3]).toBe("function");
  });

  test("hooks work against the same db obtained via getFirestore(app, bucket) each render", async () => {
    env = setup();
    const { gw, app } = env;
    gw.serverSet("users/u1", { email: "a@b.c" });
    const h = await renderHook(() => useDocument(doc(getFirestore(app as any, "(default)"), "users/u1")));
    await h.until(() => !!h.current[0]);
    expect(h.current[0]!.get("email")).toBe("a@b.c");
    expect(gw.messages("sub").length).toBe(1);
  });
});
