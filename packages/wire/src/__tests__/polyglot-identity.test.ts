// The Identity Toolkit v3 relyingparty paths firebase-admin-python's integration suite posts to
// (packages/conformance/polyglot): the same methods as accounts:{method} under their legacy names. Synthetic data only.
import { afterAll as A, beforeAll as B, describe as D, expect, test as T } from "bun:test";
import { pgGate } from "@cinderdb/core/testing";
import { startAuthCinder, type AuthCinder } from "./auth-harness";

const { afterAll, beforeAll, describe, test } = await pgGate({ afterAll: A, beforeAll: B, describe: D, test: T });

let c: AuthCinder;
const post = async (path: string, body: unknown) => {
  const r = await fetch(`http://127.0.0.1:${c.port}${path}?key=fake-api-key`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, json: (await r.json()) as any };
};
const v3 = (m: string, body: unknown) => post(`/www.googleapis.com/identitytoolkit/v3/relyingparty/${m}`, body);

beforeAll(async () => {
  c = await startAuthCinder({}, {}, { adminAccess: { ownerFrom: ["127.0.0.1", "::1", "::ffff:127.0.0.1"] }, projectId: "demo-wire" });
}, 60_000);
afterAll(async () => {
  await c?.close();
});

describe("Identity Toolkit v3 relyingparty", () => {
  test("signupNewUser, verifyPassword and getAccountInfo answer like signUp, signInWithPassword and lookup", async () => {
    const email = `v3-${Date.now()}@example.com`;
    const up = await v3("signupNewUser", { email, password: "correct-horse-3", returnSecureToken: true });
    expect(up.status).toBe(200);
    const signIn = await v3("verifyPassword", { email, password: "correct-horse-3", returnSecureToken: true });
    expect(signIn.status).toBe(200);
    expect(signIn.json.localId).toBe(up.json.localId);
    expect(typeof signIn.json.idToken).toBe("string");
    const info = await v3("getAccountInfo", { idToken: signIn.json.idToken });
    expect(info.json.users[0].email).toBe(email);
    const wrong = await v3("verifyPassword", { email, password: "wrong-horse-3", returnSecureToken: true });
    expect(wrong.status).toBe(400);
  });

  test("an unknown v3 method is a 404, not another route", async () => {
    expect((await v3("toString", {})).status).toBe(404);
    expect((await v3("notAMethod", {})).status).toBe(404);
  });
});

describe("admin links", () => {
  test("a linkDomain is refused with Firebase's INVALID_HOSTING_LINK_DOMAIN", async () => {
    const email = `link-${Date.now()}@example.com`;
    await v3("signupNewUser", { email, password: "correct-horse-4", returnSecureToken: true });
    const r = await fetch(`http://127.0.0.1:${c.port}/identitytoolkit.googleapis.com/v1/projects/demo-wire/accounts:sendOobCode`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner" },
      body: JSON.stringify({ requestType: "EMAIL_SIGNIN", email, returnOobLink: true, continueUrl: "http://localhost/", canHandleCodeInApp: true, linkDomain: "cool.link" }),
    });
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).error.message).toStartWith("INVALID_HOSTING_LINK_DOMAIN : The provided hosting link domain is not configured");
  });
});
