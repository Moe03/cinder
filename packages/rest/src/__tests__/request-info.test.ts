// onRequestDone: what the REST handler reports per request for the request logs. Never document data or the key.
import { beforeEach, describe, expect, test } from "bun:test";
import { createDocstoreHandler, REQUEST_INFO_MAX_PATHS, type RestRequestInfo, tenantsOfPaths } from "../server";
import { MemoryDocStore } from "../memory-store";

const KEY = "k".repeat(48);
const SECRET = "very-secret-field-value";
const store = new MemoryDocStore();
let seen: RestRequestInfo[] = [];
const handler = createDocstoreHandler({
  serverKey: KEY,
  stores: { "(default)": store },
  onError: () => {},
  onRequestDone: (i) => seen.push(i),
  tenantOfPath: (p) => (p.split("/")[0] === "users" ? p.split("/")[1] : null),
});
const tenantOf = (p: string) => (p.split("/")[0] === "users" ? p.split("/")[1] : null);

const get = (path: string, key: string | null = KEY) =>
  handler(new Request(`http://local${path}`, { headers: key ? { "x-docstore-key": key } : {} }));
const post = (path: string, body: unknown, key: string | null = KEY) =>
  handler(
    new Request(`http://local${path}`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...(key ? { "x-docstore-key": key } : {}) },
    })
  );
const only = () => {
  expect(seen.length).toBe(1);
  return seen[0];
};

beforeEach(() => {
  seen = [];
});

describe("onRequestDone", () => {
  test("commit: write, op counts, paths, tenant, no data", async () => {
    const res = await post("/docstore/v1/commit", {
      ops: [
        { op: "set", path: "users/w1/items/i1", data: { token: SECRET } },
        { op: "set", path: "users/w1/items/i2", data: { token: SECRET } },
        { op: "delete", path: "tools/t1" },
      ],
    });
    expect(res.status).toBe(200);
    const i = only();
    expect(i).toMatchObject({
      route: "/commit",
      method: "POST",
      kind: "write",
      database: "(default)",
      status: 200,
      ops: { set: 2, delete: 1 },
      paths: ["users/w1/items/i1", "users/w1/items/i2", "tools/t1"],
      tenants: ["w1"],
    });
    expect(i.code).toBeUndefined();
    expect(typeof i.ms).toBe("number");
    expect(JSON.stringify(i)).not.toContain(SECRET);
    expect(JSON.stringify(i)).not.toContain(KEY);
  });

  test("commit with many ops keeps the first paths and the count", async () => {
    const ops = Array.from({ length: 12 }, (_, n) => ({ op: "set", path: `users/w${n}/x/d`, data: { n } }));
    await post("/docstore/v1/commit", { ops });
    const i = only();
    expect(i.paths?.length).toBe(REQUEST_INFO_MAX_PATHS);
    expect(i.pathCount).toBe(12);
    expect(i.tenants?.length).toBe(REQUEST_INFO_MAX_PATHS);
  });

  test("failed commit reports the code", async () => {
    const res = await post("/docstore/v1/commit", { ops: [{ op: "update", path: "users/nope/x/y", data: { a: 1 } }] });
    expect(res.status).toBeGreaterThanOrEqual(400);
    const i = only();
    expect(i.kind).toBe("write");
    expect(i.status).toBe(res.status);
    expect(i.code).toBe("not-found");
  });

  test("doc get: read with its path", async () => {
    await get("/docstore/v1/doc?path=users/w9");
    expect(only()).toMatchObject({ route: "/doc", kind: "read", status: 200, paths: ["users/w9"], tenants: ["w9"], database: "(default)" });
  });

  test("query: read, parent collection only (no filter values)", async () => {
    await post("/docstore/v1/query", { spec: { parent: "tools", where: [{ field: "secret", op: "==", value: SECRET }], orderBy: [] } });
    const i = only();
    expect(i).toMatchObject({ route: "/query", kind: "read", status: 200, paths: ["tools"] });
    expect(JSON.stringify(i)).not.toContain(SECRET);
  });

  test("batchGet: read", async () => {
    await post("/docstore/v1/batchGet", { paths: ["users/a", "users/b"] });
    expect(only()).toMatchObject({ route: "/batchGet", kind: "read", status: 200, tenants: ["a", "b"] });
  });

  test("bad key: unauthenticated, reported (security log)", async () => {
    const res = await get("/docstore/v1/doc?path=users/w1", "x".repeat(48));
    expect(res.status).toBe(401);
    expect(only()).toMatchObject({ route: "/doc", status: 401, code: "unauthenticated" });
  });

  test("unknown database: code and database reported", async () => {
    await post("/docstore/v1/batchGet", { database: "nope", paths: ["users/a"] });
    expect(only()).toMatchObject({ status: 404, code: "not-found", database: "nope" });
  });

  test("no hook: handler still works", async () => {
    const plain = createDocstoreHandler({ serverKey: KEY, stores: { "(default)": store } });
    const res = await plain(new Request("http://local/docstore/v1/doc?path=users/w1", { headers: { "x-docstore-key": KEY } }));
    expect(res.status).toBe(200);
  });

  test("a throwing hook never fails the request", async () => {
    const h = createDocstoreHandler({
      serverKey: KEY,
      stores: { "(default)": store },
      onRequestDone: () => {
        throw new Error("boom");
      },
    });
    const res = await h(new Request("http://local/docstore/v1/doc?path=users/w1", { headers: { "x-docstore-key": KEY } }));
    expect(res.status).toBe(200);
  });
});

describe("tenantsOfPaths", () => {
  test("deduplicated, unmatched paths skipped", () => {
    expect(tenantsOfPaths(["users/a/x/1", "users/a", "users/b/y/2", "tools/t", "users"], tenantOf)).toEqual(["a", "b"]);
  });

  test("no tenantOfPath option: no tenants reported", async () => {
    const got: RestRequestInfo[] = [];
    const h = createDocstoreHandler({ serverKey: KEY, stores: { "(default)": store }, onRequestDone: (i) => got.push(i) });
    await h(new Request("http://local/docstore/v1/doc?path=users/w1", { headers: { "x-docstore-key": KEY } }));
    expect(got[0]!.tenants).toBeUndefined();
  });
});
