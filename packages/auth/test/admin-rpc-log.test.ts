// What the auth server logs about admin RPC calls: hashed subjects and caller hints, never raw ids, emails or tokens.
//   cd packages/auth && bun test test/admin-rpc-log.test.ts
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { AUTH_ADMIN_CALLER_HEADER, RemoteAuth, adminRpcLogFields, rpcCallerHint, sanitizeCallerHint, subjectTag } from "../src/admin-rpc";

const sha12 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);

const rpcReq = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://local/admin/v1/rpc", { method: "POST", body: JSON.stringify(body), headers });

describe("subjectTag", () => {
  test("first 12 hex of sha256; emails are lowercased first", async () => {
    expect(await subjectTag("abcUID123")).toBe(sha12("abcUID123"));
    expect(await subjectTag("A.User@Example.com")).toBe(sha12("a.user@example.com"));
  });
});

describe("adminRpcLogFields", () => {
  test("uid methods log the method and a hashed uid", async () => {
    const f = await adminRpcLogFields(rpcReq({ method: "getUser", args: ["uid-1"] }, { [AUTH_ADMIN_CALLER_HEADER]: "worker:production route:/api/x" }));
    expect(f).toEqual({ rpc: "getUser", subject: sha12("uid-1"), caller: "worker:production route:/api/x" });
    expect(JSON.stringify(f)).not.toContain("uid-1");
  });

  test("emails are hashed, tokens are never used as a subject, createUser uses properties.uid", async () => {
    const e = await adminRpcLogFields(rpcReq({ method: "getUserByEmail", args: ["Who@Example.com"] }));
    expect(e).toEqual({ rpc: "getUserByEmail", subject: sha12("who@example.com") });
    const t = await adminRpcLogFields(rpcReq({ method: "verifyIdToken", args: ["eyJ.secret.token", true] }));
    expect(t).toEqual({ rpc: "verifyIdToken" });
    const c = await adminRpcLogFields(rpcReq({ method: "createUser", args: [{ uid: "new-1", email: "n@example.com", password: "pw" }] }));
    expect(c).toEqual({ rpc: "createUser", subject: sha12("new-1") });
    const c2 = await adminRpcLogFields(rpcReq({ method: "createUser", args: [{ email: "n@example.com" }] }));
    expect(c2).toEqual({ rpc: "createUser" });
  });

  test("bad bodies and hostile caller headers", async () => {
    const r = new Request("http://local/admin/v1/rpc", { method: "POST", body: "nope", headers: { [AUTH_ADMIN_CALLER_HEADER]: "a\"b<c>{d}\u0007e" } });
    expect(await adminRpcLogFields(r)).toEqual({ caller: "abcde" });
    // the request body stays readable for the handler
    const ok = rpcReq({ method: "getUser", args: ["u"] });
    await adminRpcLogFields(ok);
    expect(((await ok.json()) as any).method).toBe("getUser");
    expect(sanitizeCallerHint("x".repeat(500))!.length).toBe(120);
    expect(sanitizeCallerHint("someone@example.com")).toBe("someoneexample.com");
  });
});

describe("rpcCallerHint", () => {
  test("names the Next.js route from a bundled stack", () => {
    const stack = [
      "Error",
      "    at RemoteAuth.rpc (/var/task/.next/server/chunks/8123.js:1:2000)",
      "    at RemoteAuth.getUser (/var/task/.next/server/chunks/8123.js:1:3000)",
      "    at ensureUser (/var/task/.next/server/chunks/552.js:4:10)",
      "    at async POST (/var/task/.next/server/app/api/auth/client/login/route.js:1:900)",
    ].join("\n");
    expect(rpcCallerHint(stack)).toBe("route:/api/auth/client/login");
    expect(rpcCallerHint("Error\n    at async GET (C:\\app\\src\\app\\api\\[region]\\agents\\route.ts:3:1)")).toBe("route:/api/[region]/agents");
  });

  test("falls back to the first file outside the auth plumbing", () => {
    const stack = [
      "Error",
      "    at RemoteAuth.rpc (/repo/packages/auth/src/admin-rpc.ts:10:1)",
      "    at Object.getUser (/repo/packages/firebase-switch/auth.ts:20:1)",
      "    at callerFromDecoded (/repo/src/app/api/auth/totp/utils.ts:175:30)",
    ].join("\n");
    expect(rpcCallerHint(stack)).toBe("file:utils.ts");
    expect(rpcCallerHint("Error\n    at node:internal/x:1:1")).toBeNull();
  });
});

describe("RemoteAuth sends the caller header", () => {
  let seen: string | null = null;
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (r) => ((seen = r.headers.get(AUTH_ADMIN_CALLER_HEADER)), Response.json({ ok: true, result: { uid: "u" } })),
  });
  afterAll(() => srv.stop(true));

  test("service name; this test file sits in the auth package, which the hint skips as plumbing", async () => {
    const remote = new RemoteAuth({ url: `http://127.0.0.1:${srv.port}`, serverKey: "k".repeat(40), service: "worker:production" });
    await remote.getUser("u");
    expect(seen).toBe("worker:production");
  });
});
