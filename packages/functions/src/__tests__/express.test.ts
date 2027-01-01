// onRequest(app) with a real Express 5 app: routing below the function name, express.json() on the already
// parsed body, req.params, res.status().json(), and the host's own helpers for plain handlers.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { FunctionsHost } from "../host";
import { onRequest } from "../v2/https";
import * as v1 from "../v1/index";

// Loaded untyped: the package ships no types and @types/express is not worth a dependency for one test.
const express: any = createRequire(import.meta.url)("express");
let host: FunctionsHost;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.get("/users/:id", (req: any, res: any) => {
    res.json({ id: req.params.id, q: req.query.q ?? null, path: req.path });
  });
  app.post("/echo", (req: any, res: any) => {
    res.status(201).json({ body: req.body, raw: req.rawBody?.toString("utf8") ?? null });
  });
  app.use((_req: any, res: any) => {
    res.status(404).send("express 404");
  });
  host = new FunctionsHost({
    module: {
      api: onRequest(app as any),
      plain: v1.https.onRequest((req, res) => {
        res.set("x-a", "1").type("text").status(202).send(`${req.method} ${req.path} ${req.get("x-test") ?? ""} ${req.is("json") ? "json" : "no"}`);
      }),
      redir: onRequest((_req, res) => res.redirect(301, "/elsewhere")),
      form: onRequest((req, res) => {
        res.json(req.body);
      }),
    },
    port: 0,
    hostname: "127.0.0.1",
    log: () => {},
  });
  await host.start();
});

afterAll(async () => {
  await host?.stop();
});

describe("Express compatibility", () => {
  test("an Express app as the handler", async () => {
    let r = await fetch(`${host.url}/api/users/42?q=x`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ id: "42", q: "x", path: "/users/42" });
    r = await fetch(`${host.url}/api/echo`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"a":[1,2]}' });
    expect(r.status).toBe(201);
    expect(await r.json()).toEqual({ body: { a: [1, 2] }, raw: '{"a":[1,2]}' });
    r = await fetch(`${host.url}/api/missing`);
    expect(r.status).toBe(404);
    expect(await r.text()).toBe("express 404");
  });

  test("the built-in req/res helpers", async () => {
    let r = await fetch(`${host.url}/plain/x/y`, { method: "POST", headers: { "x-test": "hi", "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(202);
    expect(r.headers.get("x-a")).toBe("1");
    expect(r.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await r.text()).toBe("POST /x/y hi json");
    r = await fetch(`${host.url}/redir`, { redirect: "manual" });
    expect(r.status).toBe(301);
    expect(r.headers.get("location")).toBe("/elsewhere");
    r = await fetch(`${host.url}/form`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "a=1&b=2&b=3" });
    expect(await r.json()).toEqual({ a: "1", b: ["2", "3"] });
    r = await fetch(`${host.url}/form`, { method: "POST", headers: { "content-type": "application/json" }, body: "{oops" });
    expect(r.status).toBe(400);
  });
});
