// The admin RPC carries the server key: a browser must never build the client or send a request.
import { afterEach, describe, expect, test } from "bun:test";
import { RemoteAuth, isBrowser, remoteAuthFromEnv } from "../src/admin-rpc";

const g = globalThis as any;
const KEY = "k".repeat(48);

function fakeBrowser() {
  g.window = {};
  g.document = {};
}
afterEach(() => {
  delete g.window;
  delete g.document;
});

describe("admin RPC browser guard", () => {
  test("server: builds the client from env", () => {
    expect(isBrowser()).toBe(false);
    expect(remoteAuthFromEnv({ CINDER_AUTH_REMOTE_URL: "https://auth.example", CINDER_AUTH_SERVER_KEY: KEY })).toBeInstanceOf(RemoteAuth);
  });

  test("browser: no client from env, constructor refuses", () => {
    fakeBrowser();
    expect(isBrowser()).toBe(true);
    expect(remoteAuthFromEnv({ CINDER_AUTH_REMOTE_URL: "https://auth.example", CINDER_AUTH_SERVER_KEY: KEY })).toBeNull();
    expect(() => new RemoteAuth({ url: "https://auth.example", serverKey: KEY })).toThrow(/server-only/);
  });

  test("browser: an existing client sends nothing", async () => {
    let calls = 0;
    const remote = new RemoteAuth({
      url: "https://auth.example",
      serverKey: KEY,
      fetch: (async () => {
        calls++;
        return new Response("{}");
      }) as any,
    });
    fakeBrowser();
    await expect(remote.getUser("u1")).rejects.toThrow(/server-only/);
    expect(calls).toBe(0);
  });
});
