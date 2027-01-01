// The Cloud Run relay (relay/index.mjs) forwards only Firestore events of its configured database, with a body cap
// (security review N6). A local stand-in for Pub/Sub records what the relay publishes.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";

const RELAY = join(import.meta.dir, "..", "..", "relay", "index.mjs");
const SOURCE = "projects/demo-relay/databases/(default)";
const published: any[] = [];
let pubsub: ReturnType<typeof Bun.serve>;
let relay: ChildProcess;
let port: number;

beforeAll(async () => {
  pubsub = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body: any = await req.json();
      published.push(...body.messages);
      return Response.json({ messageIds: body.messages.map((_: unknown, i: number) => String(i)) });
    },
  });
  port = 20000 + Math.floor(Math.random() * 20000);
  relay = spawn("node", [RELAY], {
    env: { PATH: process.env.PATH ?? "", CINDER_RELAY_TOPIC: "projects/demo-relay/topics/t", CINDER_RELAY_SOURCE: SOURCE, CINDER_RELAY_MAX_BYTES: "1024", PORT: String(port), PUBSUB_EMULATOR_HOST: `127.0.0.1:${pubsub.port}` },
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`http://127.0.0.1:${port}/healthz`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw new Error("relay did not start");
}, 15_000);

afterAll(() => {
  relay?.kill();
  pubsub?.stop(true);
});

const headers = (o: Record<string, string> = {}) => ({
  "content-type": "application/protobuf",
  "ce-id": `e-${Math.random()}`,
  "ce-type": "google.cloud.firestore.document.v1.written",
  "ce-source": `//firestore.googleapis.com/${SOURCE}`,
  "ce-database": "(default)",
  "ce-time": "2026-01-01T00:00:00Z",
  ...o,
});

const post = (h: Record<string, string>, body: Uint8Array = new Uint8Array([1, 2, 3])) =>
  fetch(`http://127.0.0.1:${port}/`, { method: "POST", headers: h, body: body as Uint8Array<ArrayBuffer> }).then((r) => r.status, () => 0);

describe("relay", () => {
  test("forwards an event of the configured database", async () => {
    const n = published.length;
    expect(await post(headers())).toBe(204);
    expect(published.length).toBe(n + 1);
    expect(published.at(-1).attributes["ce-source"]).toBe(`//firestore.googleapis.com/${SOURCE}`);
  });

  test("rejects other sources, databases, types and plain POSTs without publishing", async () => {
    const n = published.length;
    expect(await post(headers({ "ce-source": "//firestore.googleapis.com/projects/evil/databases/(default)" }))).toBe(400);
    expect(await post(headers({ "ce-database": "eu" }))).toBe(400);
    expect(await post(headers({ "ce-type": "com.example.anything" }))).toBe(400);
    expect(await post({ "content-type": "text/plain" })).toBe(400);
    expect(published.length).toBe(n);
  });

  test("rejects a body over the cap", async () => {
    const n = published.length;
    const status = await post(headers(), new Uint8Array(4096));
    expect([413, 0]).toContain(status);
    expect(published.length).toBe(n);
  });
});
