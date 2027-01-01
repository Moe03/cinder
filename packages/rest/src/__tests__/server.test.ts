// Server unit tests: auth, routing, validation, structuredQuery translation, Node adapter,
// and the client's cache and failure handling. No emulator needed.

import { afterAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createDocstoreHandler, timingSafeEqualStrings, toNodeHandler } from "../server";
import { MemoryDocStore } from "../memory-store";
import { structuredQueryToSpec } from "../structured-query";
import { formatRfc3339, fromTypedValue, parseFieldPath, parseRfc3339, toTypedValue } from "../firestore-json";

const KEY = "s".repeat(48);
const store = new MemoryDocStore();
const handler = createDocstoreHandler({ serverKey: KEY, stores: { "(default)": store } });

function req(path: string, init: RequestInit & { key?: string | null } = {}) {
  const headers = new Headers(init.headers);
  if (init.key !== null) headers.set("x-docstore-key", init.key ?? KEY);
  return handler(new Request(`http://local${path}`, { ...init, headers }));
}

const post = (path: string, body: unknown, key?: string | null) =>
  req(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" }, key });

await store.commit([
  { op: "set", path: "users/u1", data: { a: 1, tags: ["x"] } },
  { op: "set", path: "users/u2", data: { a: 2 } },
]);

describe("auth", () => {
  test("missing key -> 401 unauthenticated", async () => {
    const res = await req("/docstore/v1/doc?path=users/u1", { key: null });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, code: "unauthenticated", message: "Missing or invalid docstore key" });
  });
  test("wrong key of same length -> 401", async () => {
    expect((await req("/docstore/v1/doc?path=users/u1", { key: "t".repeat(48) })).status).toBe(401);
  });
  test("prefix of the key -> 401", async () => {
    expect((await req("/docstore/v1/doc?path=users/u1", { key: KEY.slice(0, 47) })).status).toBe(401);
  });
  test("key with extra suffix -> 401", async () => {
    expect((await post("/docstore/v1/query", { spec: { parent: "users", where: [], orderBy: [] } }, KEY + "x")).status).toBe(401);
  });
  test("auth is checked before body parsing and on every route", async () => {
    for (const route of ["/docstore/v1/query", "/docstore/v1/commit", "/docstore/v1/batchGet", "/docstore/v1/nope"]) {
      const res = await req(route, { method: "POST", body: "not json", key: "wrong" });
      expect(res.status).toBe(401);
    }
  });
  test("unauthenticated commit does not write", async () => {
    await post("/docstore/v1/commit", { ops: [{ op: "delete", path: "users/u1" }] }, "nope");
    expect(await store.get("users/u1")).not.toBeNull();
  });
  test("short server keys are refused at startup", () => {
    expect(() => createDocstoreHandler({ serverKey: "short", stores: {} })).toThrow();
  });
  test("several keys can be accepted at once (rotation)", async () => {
    const OLD = "o".repeat(40);
    const h = createDocstoreHandler({ serverKey: [KEY, OLD], stores: { "(default)": store } });
    for (const k of [KEY, OLD]) expect((await h(new Request("http://local/docstore/v1/doc?path=users/u1", { headers: { "x-docstore-key": k } }))).status).toBe(200);
    expect((await h(new Request("http://local/docstore/v1/doc?path=users/u1", { headers: { "x-docstore-key": "n".repeat(40) } }))).status).toBe(401);
    expect(() => createDocstoreHandler({ serverKey: [KEY, "short"], stores: {} })).toThrow();
    expect(() => createDocstoreHandler({ serverKey: [], stores: {} })).toThrow();
  });
  test(". and .. path segments are refused", async () => {
    expect((await req("/docstore/v1/doc?path=users/..")).status).toBe(400);
    expect((await post("/docstore/v1/commit", { ops: [{ op: "set", path: "./x", data: {} }] })).status).toBe(400);
  });
  test("a chunked body over the limit is refused without buffering it all", async () => {
    let sent = 0;
    const chunk = new Uint8Array(1 << 20).fill(32);
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        sent += chunk.byteLength;
        if (sent > 64 << 20) c.close();
        else c.enqueue(chunk);
      },
    });
    const res = await handler(
      new Request("http://local/docstore/v1/query", { method: "POST", body, headers: { "x-docstore-key": KEY }, duplex: "half" } as RequestInit)
    );
    expect(res.status).toBe(429);
    expect(sent).toBeLessThan(40 << 20);
  });
  test("timingSafeEqualStrings", async () => {
    expect(await timingSafeEqualStrings("abc", "abc")).toBe(true);
    expect(await timingSafeEqualStrings("abc", "abd")).toBe(false);
    expect(await timingSafeEqualStrings("abc", "abcd")).toBe(false);
  });
});

describe("routes", () => {
  test("GET doc", async () => {
    const body: any = await (await req("/docstore/v1/doc?path=users/u1")).json();
    expect(body.ok).toBe(true);
    expect(body.doc.path).toBe("users/u1");
    expect(body.doc.data).toEqual({ a: 1, tags: ["x"] });
    expect(body.doc.createTime).toMatch(/Z$/);
  });
  test("GET missing doc -> doc null", async () => {
    expect(await (await req("/docstore/v1/doc?path=users/zz")).json()).toEqual({ ok: true, doc: null });
  });
  test("GET collection path -> 400", async () => {
    const res = await req("/docstore/v1/doc?path=users");
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).code).toBe("invalid-argument");
  });
  test("unknown database -> 404", async () => {
    const res = await req("/docstore/v1/doc?path=users/u1&database=nope");
    expect(res.status).toBe(404);
  });
  test("unknown route -> 404", async () => {
    expect((await req("/docstore/v1/whatever")).status).toBe(404);
    expect((await req("/other")).status).toBe(404);
  });
  test("query with protocol spec", async () => {
    const body: any = await (await post("/docstore/v1/query", { spec: { parent: "users", where: [{ field: "a", op: ">", value: 1 }], orderBy: [] } })).json();
    expect(body.docs.map((d: any) => d.path)).toEqual(["users/u2"]);
  });
  test("query with structuredQuery", async () => {
    const body: any = await (
      await post("/docstore/v1/query", {
        structuredQuery: { from: [{ collectionId: "users" }], where: { fieldFilter: { field: { fieldPath: "tags" }, op: "ARRAY_CONTAINS", value: { stringValue: "x" } } } },
      })
    ).json();
    expect(body.docs.map((d: any) => d.path)).toEqual(["users/u1"]);
  });
  test("spec and structuredQuery together -> 400", async () => {
    expect((await post("/docstore/v1/query", { spec: { parent: "users", where: [], orderBy: [] }, structuredQuery: { from: [{ collectionId: "users" }] } })).status).toBe(400);
  });
  test("invalid JSON -> 400", async () => {
    expect((await req("/docstore/v1/query", { method: "POST", body: "{" })).status).toBe(400);
  });
  test("commit is atomic: a failing op leaves earlier ops unapplied", async () => {
    const res = await post("/docstore/v1/commit", {
      ops: [
        { op: "set", path: "users/u3", data: { a: 3 } },
        { op: "create", path: "users/u1", data: {} },
      ],
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).code).toBe("already-exists");
    expect(await store.get("users/u3")).toBeNull();
  });
  test("commit update on missing doc -> 404 not-found", async () => {
    const res = await post("/docstore/v1/commit", { ops: [{ op: "update", path: "users/zz", data: { a: 1 } }] });
    expect(res.status).toBe(404);
  });
  test("commit validation", async () => {
    for (const ops of [[], [{ op: "set", path: "users", data: {} }], [{ op: "nope", path: "users/a" }], [{ op: "set", path: "users/a", data: [] }], "x"]) {
      expect((await post("/docstore/v1/commit", { ops })).status).toBe(400);
    }
  });
  test("commit returnDocs + transforms", async () => {
    const body: any = await (
      await post("/docstore/v1/commit", {
        ops: [{ op: "set", path: "users/u4", data: { n: { __fv: "increment", v: 2 }, t: { __fv: "serverTimestamp" } }, merge: true }],
        returnDocs: true,
      })
    ).json();
    expect(body.docs[0].data.n).toBe(2);
    expect(body.docs[0].data.t.__t).toBe("ts");
  });
  test("batchGet keeps order and nulls", async () => {
    const body: any = await (await post("/docstore/v1/batchGet", { paths: ["users/u2", "users/zz", "users/u1"] })).json();
    expect(body.docs.map((d: any) => d && d.path)).toEqual(["users/u2", null, "users/u1"]);
  });
  test("store errors without a known code are hidden as internal", async () => {
    const quiet = console.error;
    console.error = () => {};
    const broken = createDocstoreHandler({
      serverKey: KEY,
      stores: { "(default)": { get: async () => { throw new Error("db password is hunter2"); }, getAll: async () => [], query: async () => [], commit: async () => ({ version: 1 }) } },
    });
    const res = await broken(new Request("http://l/docstore/v1/doc?path=a/b", { headers: { "x-docstore-key": KEY } }));
    console.error = quiet;
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("hunter2");
  });
});

describe("structuredQuery translator", () => {
  test("full query", () => {
    const spec = structuredQueryToSpec(`projects/p/databases/(default)/documents/projects/a`, {
      from: [{ collectionId: "kb" }],
      where: {
        compositeFilter: {
          op: "AND",
          filters: [
            { fieldFilter: { field: { fieldPath: "status" }, op: "IN", value: { arrayValue: { values: [{ stringValue: "done" }] } } } },
            { unaryFilter: { op: "IS_NOT_NULL", field: { fieldPath: "createdAt" } } },
          ],
        },
      },
      orderBy: [{ field: { fieldPath: "createdAt" }, direction: "DESCENDING" }],
      startAt: { values: [{ integerValue: "3" }], before: true },
      endAt: { values: [{ integerValue: "1" }] },
      offset: 1,
      limit: { value: 5 },
      select: { fields: [{ fieldPath: "status" }] },
    });
    expect(spec).toEqual({
      parent: "projects/a/kb",
      where: [{ op: "and", filters: [{ field: "status", op: "in", value: ["done"] }, { field: "createdAt", op: "!=", value: null }] }],
      orderBy: [{ field: "createdAt", dir: "desc" }],
      startAt: [3],
      endAt: [1],
      offset: 1,
      limit: 5,
      select: ["status"],
    });
  });
  test("collection group", () => {
    expect(structuredQueryToSpec("", { from: [{ collectionId: "threads", allDescendants: true }] })).toEqual({
      parent: "",
      collectionId: "threads",
      allDescendants: true,
      where: [],
      orderBy: [],
    });
  });
  test("rejects what Firestore rejects", () => {
    const bad = [
      { from: [{ collectionId: "x" }], where: { fieldFilter: { field: { fieldPath: "a" }, op: "==", value: { stringValue: "1" } } } },
      { from: [{ collectionId: "x" }], where: { fieldFilter: { field: { fieldPath: "a" }, op: "EQUAL", value: { integerValue: 1.5 } } } },
      { from: [{ collectionId: "x" }], where: { fieldFilter: { field: { fieldPath: "a-b" }, op: "EQUAL", value: { stringValue: "1" } } } },
      { from: [{ collectionId: "x" }], where: { fieldFilter: { field: { fieldPath: "a" }, op: "IN", value: { stringValue: "1" } } } },
      { from: [] },
      { from: [{ collectionId: "" }] },
      { from: [{ collectionId: "x" }], bogus: 1 },
    ];
    for (const q of bad) expect(() => structuredQueryToSpec("", q)).toThrow();
    expect(() => structuredQueryToSpec("users", { from: [{ collectionId: "x" }] })).toThrow();
  });
});

describe("value conversion", () => {
  test("timestamps use 0, 3, 6 or 9 digits", () => {
    expect(formatRfc3339({ seconds: 0, nanos: 0 })).toBe("1970-01-01T00:00:00Z");
    expect(formatRfc3339({ seconds: 0, nanos: 120_000_000 })).toBe("1970-01-01T00:00:00.120Z");
    expect(formatRfc3339({ seconds: 0, nanos: 123_456_000 })).toBe("1970-01-01T00:00:00.123456Z");
    expect(formatRfc3339({ seconds: 0, nanos: 1 })).toBe("1970-01-01T00:00:00.000000001Z");
    expect(parseRfc3339("2026-01-01T02:00:00.5+02:00")).toEqual({ seconds: Date.UTC(2026, 0, 1) / 1000, nanos: 500_000_000 });
  });
  test("round trips", () => {
    const ctx = { projectId: "p", database: "(default)" };
    const values = [null, true, 1, -1, 2.5, "s", [], {}, [1, { a: [] }], { __t: "ts", s: 5, n: 1000 }, { __t: "ref", p: "a/b" }, { __t: "bytes", b: "AA==" }, { __t: "geo", lat: 1, lng: 2 }, { __t: "vec", v: [1, 2] }, { __t: "num", v: "NaN" }];
    for (const v of values) expect(fromTypedValue(toTypedValue(v, ctx))).toEqual(v);
  });
  test("field paths", () => {
    expect(parseFieldPath("a.b")).toEqual(["a", "b"]);
    expect(parseFieldPath("`a.b`.c")).toEqual(["a.b", "c"]);
    expect(() => parseFieldPath("a-b")).toThrow();
    expect(() => parseFieldPath("a.")).toThrow();
  });
});

describe("Node adapter", () => {
  let server: Server;
  afterAll(() => server?.close());
  test("serves over node:http and passes non-docstore paths to next()", async () => {
    const node = toNodeHandler(handler);
    let nextCalled = false;
    server = createServer((rq, rs) =>
      node(rq, rs, () => {
        nextCalled = true;
        rs.writeHead(418);
        rs.end();
      })
    );
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const ok: any = await (await fetch(`${base}/docstore/v1/batchGet`, { method: "POST", headers: { "x-docstore-key": KEY }, body: JSON.stringify({ paths: ["users/u1"] }), signal: AbortSignal.timeout(5000) })).json();
    expect(ok.docs[0].path).toBe("users/u1");
    expect((await fetch(`${base}/docstore/v1/doc?path=users/u1`, { signal: AbortSignal.timeout(5000) })).status).toBe(401);
    expect((await fetch(`${base}/elsewhere`, { signal: AbortSignal.timeout(5000) })).status).toBe(418);
    expect(nextCalled).toBe(true);
  });
});
