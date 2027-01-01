// The REST transport for Node servers keeps connections open between requests minutes apart, so reads a minute
// apart stop paying a TCP + TLS handshake each time.
import { afterAll, beforeAll, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createKeepAliveFetch } from "../node-keepalive-fetch";

let server: http.Server;
let base = "";
let connections = 0;
const seen: Array<{ method: string; url: string; auth?: string; body: string }> = [];
/** Paths whose next request has its socket destroyed without an answer (a server closing an idle socket). */
const dropNext = new Set<string>();

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const path = new URL(req.url!, "http://x").pathname;
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
      if (dropNext.has(path)) {
        dropNext.delete(path);
        req.socket.destroy();
        return;
      }
      if (path === "/empty") {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(path === "/missing" ? 404 : 200, { "content-type": "application/json", "x-two": ["a", "b"] });
      res.end(JSON.stringify({ ok: true, path, body }));
    });
  });
  server.keepAliveTimeout = 60_000;
  server.on("connection", () => (connections += 1));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => server.close());

test("requests spaced out reuse one connection", async () => {
  const f = createKeepAliveFetch();
  const before = connections;
  for (let i = 0; i < 3; i++) {
    const r = await f(`${base}/docstore/v1/doc?path=a`, { headers: { authorization: "Bearer k" } });
    expect(r.status).toBe(200);
    expect((await r.json()).path).toBe("/docstore/v1/doc");
    await Bun.sleep(150);
  }
  expect(connections - before).toBe(1);
  expect(f.sockets()[`127.0.0.1:${new URL(base).port}`]).toEqual({ open: 1, idle: 1 });
  f.destroy();
});

test("POST body, headers and status come through as a standard Response", async () => {
  const f = createKeepAliveFetch();
  const r = await f(`${base}/missing`, {
    method: "POST",
    headers: { authorization: "Bearer k", "content-type": "application/json" },
    body: JSON.stringify({ q: "é" }),
  });
  expect(r.status).toBe(404);
  expect(r.ok).toBe(false);
  expect(r.headers.get("x-two")).toBe("a, b");
  expect((await r.json()).body).toBe(JSON.stringify({ q: "é" }));
  const last = seen[seen.length - 1];
  expect(last.method).toBe("POST");
  expect(last.auth).toBe("Bearer k");
  expect((await f(`${base}/empty`)).status).toBe(204);
  f.destroy();
});

test("a read on a reused socket the server closed is sent again; a write is not", async () => {
  const f = createKeepAliveFetch();
  await (await f(`${base}/docstore/v1/doc`)).arrayBuffer(); // open a socket to reuse
  dropNext.add("/docstore/v1/doc");
  const r = await f(`${base}/docstore/v1/doc`);
  expect(r.status).toBe(200);

  await (await f(`${base}/docstore/v1/doc`)).arrayBuffer();
  dropNext.add("/docstore/v1/commit");
  const sent = seen.length;
  await expect(f(`${base}/docstore/v1/commit`, { method: "POST", body: "{}" })).rejects.toThrow();
  expect(seen.length - sent).toBe(1); // never twice
  f.destroy();
});

test("warm opens that many connections and keeps them idle for the next requests", async () => {
  const f = createKeepAliveFetch();
  const before = connections;
  const r = await f.warm(`${base}/docstore/v1/doc?path=ping`, 4, { headers: { authorization: "Bearer k" } });
  expect(r).toMatchObject({ ok: 4, failed: 0 });
  expect(connections - before).toBe(4);
  expect(f.sockets()[`127.0.0.1:${new URL(base).port}`].idle).toBe(4);
  await Promise.all([1, 2, 3, 4].map(() => f(`${base}/docstore/v1/doc`).then((x) => x.arrayBuffer())));
  expect(connections - before).toBe(4);
  f.destroy();
});

test("an aborted request rejects", async () => {
  const f = createKeepAliveFetch();
  const ctrl = new AbortController();
  ctrl.abort();
  await expect(f(`${base}/docstore/v1/doc`, { signal: ctrl.signal })).rejects.toThrow();
  f.destroy();
});
