// Streaming callables (firebase-functions v2 onCall with response.sendChunk, httpsCallable(...).stream()): the
// server-sent events protocol firebase-functions speaks, over a real HTTP server.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { HttpsError } from "../errors";
import * as v1 from "../v1/index";
import * as v2 from "../v2/index";

const defs: Record<string, any> = {
  count: v2.https.onCall(async (req, res) => {
    const n = Number(req.data?.n ?? 3);
    const sent: boolean[] = [];
    for (let i = 1; i <= n; i++) sent.push(await res.sendChunk({ i }));
    return { streamed: req.acceptsStreaming, sent };
  }),
  failsAfterChunk: v2.https.onCall(async (_req, res) => {
    await res.sendChunk("first");
    throw new HttpsError("failed-precondition", "stopped", { at: 1 });
  }),
  crashes: v2.https.onCall(async (_req, res) => {
    await res.sendChunk("first");
    throw new Error("secret detail");
  }),
  quiet: v2.https.onCall({ heartbeatSeconds: 0.05 }, async () => {
    await new Promise((r) => setTimeout(r, 180));
    return "done";
  }),
  waitsForAbort: v2.https.onCall(async (_req, res) => {
    await res.sendChunk("hello");
    await new Promise<void>((r) => res.signal.addEventListener("abort", () => r()));
    aborted = true;
    return "never sent";
  }),
  v1fn: v1.https.onCall(() => "v1"),
};
let aborted = false;

let server: Server;
let base = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    const name = (req.url ?? "/").slice(1).split("?")[0]!;
    const fn = defs[name];
    if (!fn) return void res.writeHead(404).end();
    void fn(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections?.();
  server.close();
});

const call = (name: string, data: unknown, stream = true, signal?: AbortSignal) =>
  fetch(`${base}/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(stream ? { accept: "text/event-stream" } : {}) },
    body: JSON.stringify({ data }),
    signal,
  });

describe("streaming callables", () => {
  test("each sendChunk is a message event, then the result", async () => {
    const r = await call("count", { n: 2 });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/event-stream");
    expect(await r.text()).toBe('data: {"message":{"i":1}}\n\ndata: {"message":{"i":2}}\n\ndata: {"result":{"streamed":true,"sent":[true,true]}}\n\n');
  });

  test("without Accept: text/event-stream the chunks are dropped and the result is plain JSON", async () => {
    const r = await call("count", { n: 2 }, false);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ result: { streamed: false, sent: [false, false] } });
  });

  test("an HttpsError after chunks ends the stream with an error event (status stays 200)", async () => {
    const r = await call("failsAfterChunk", null);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('data: {"message":"first"}\n\ndata: {"error":{"status":"FAILED_PRECONDITION","message":"stopped","details":{"at":1}}}\n\n');
  });

  test("any other error is INTERNAL in the stream too", async () => {
    const r = await call("crashes", null);
    expect(await r.text()).toBe('data: {"message":"first"}\n\ndata: {"error":{"status":"INTERNAL","message":"INTERNAL"}}\n\n');
  });

  test("a quiet stream gets : ping comments every heartbeatSeconds", async () => {
    const text = await (await call("quiet", null)).text();
    expect(text).toContain(": ping\n\n");
    expect(text.endsWith('data: {"result":"done"}\n\n')).toBe(true);
  });

  test("the client leaving aborts response.signal", async () => {
    const ac = new AbortController();
    const r = await call("waitsForAbort", null, true, ac.signal);
    const reader = r.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toBe('data: {"message":"hello"}\n\n');
    ac.abort();
    for (let i = 0; i < 50 && !aborted; i++) await new Promise((r) => setTimeout(r, 20));
    expect(aborted).toBe(true);
  });

  test("v1 callables refuse a streaming request, as firebase-functions does", async () => {
    const r = await call("v1fn", null);
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: { status: "INVALID_ARGUMENT", message: "Unsupported Accept header 'text/event-stream'" } });
  });

  test("fn.run passes a non-streaming response", async () => {
    expect(await (defs.count as any).run({ data: { n: 1 }, acceptsStreaming: false })).toEqual({ streamed: false, sent: [false] });
  });
});
