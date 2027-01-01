// Auth events into the cinder_events outbox (@cinderdb/triggers), delivered by a real EventRunner, and blocking
// functions over the functions host's HTTP protocol (createBlockingHookClient against a stand-in host). Synthetic
// data only.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { EventRunner, onCinderEvent, type CinderEvent } from "@cinderdb/triggers/event-runner";
import type { BlockingHookRequest } from "@cinderdb/triggers/events";
import { _resetAuthInstances, configureWebAuth, deleteUser, getAuth, signInAnonymously, signInWithEmailAndPassword, signOut } from "../src/web";
import { createBlockingHookClient } from "../src/server";
import { api, idTokenFor, startHarness, type Harness } from "./helpers";

const SECRET = "hook-secret-0123456789abcdef";
let h: Harness;
let host: ReturnType<typeof Bun.serve>;
let runner: EventRunner;
const delivered: CinderEvent[] = [];
const hookCalls: { event: string; req: BlockingHookRequest }[] = [];
/** What the stand-in host answers per event: a result, or an error in the callable protocol. */
let answer: (event: string, req: BlockingHookRequest) => { status: number; body: unknown } = () => ({ status: 200, body: { result: null } });

const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};
async function caught(p: Promise<unknown>): Promise<any> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected an error");
}
const until = async (fn: () => unknown, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};
const eventsFor = (kind: string, uid: string) => delivered.filter((e) => e.kind === kind && e.subject === uid);

beforeAll(async () => {
  host = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const m = new URL(req.url).pathname.match(/^\/__cinder\/blocking\/(beforeCreate|beforeSignIn)$/);
      if (!m) return Response.json({ error: { status: "NOT_FOUND", message: "no such hook" } }, { status: 404 });
      if (req.headers.get("authorization") !== `Bearer ${SECRET}`) return Response.json({ error: { status: "UNAUTHENTICATED", message: "bad secret" } }, { status: 401 });
      const { data } = (await req.json()) as { data: BlockingHookRequest };
      hookCalls.push({ event: m[1]!, req: data });
      const a = answer(m[1]!, data);
      return Response.json(a.body, { status: a.status });
    },
  });
  h = await startHarness({
    anonymous: true,
    blockingHooks: createBlockingHookClient({ url: `http://127.0.0.1:${host.port}`, secret: SECRET }),
  });
  runner = new EventRunner({
    pool: h.pool,
    listen: h.url,
    pollIntervalMs: 100,
    log: () => {},
    definitions: [{ ...onCinderEvent({ kinds: ["auth.user.created", "auth.user.deleted"] }, (e) => void delivered.push(e)), name: "authEvents" }],
  });
  await runner.start();
  _resetAuthInstances();
  configureWebAuth({ baseURL: h.baseURL, storage: mem(), autoRefresh: false });
});
afterAll(async () => {
  _resetAuthInstances();
  await runner?.stop();
  host?.stop(true);
  await h?.close();
});

describe("auth events", () => {
  test("admin createUser and deleteUser publish auth.user.created / auth.user.deleted with the UserRecord", async () => {
    await h.admin.createUser({ uid: "evtAdmin0001", email: "evt.admin@example.test", displayName: "Evt Admin" });
    await until(() => eventsFor("auth.user.created", "evtAdmin0001").length);
    const created = eventsFor("auth.user.created", "evtAdmin0001")[0]!;
    expect(created.data).toMatchObject({ uid: "evtAdmin0001", email: "evt.admin@example.test", displayName: "Evt Admin", disabled: false });
    expect(created.data.metadata.creationTime).toBeTruthy();

    await h.admin.deleteUser("evtAdmin0001");
    await until(() => eventsFor("auth.user.deleted", "evtAdmin0001").length);
    expect(eventsFor("auth.user.deleted", "evtAdmin0001")[0]!.data).toMatchObject({ uid: "evtAdmin0001", email: "evt.admin@example.test" });
  });

  test("a failed write publishes nothing: the outbox row rolls back with it", async () => {
    await h.admin.createUser({ uid: "evtDup00001", email: "dup@example.test" });
    await caught(h.admin.createUser({ uid: "evtDup00002", email: "dup@example.test" }));
    const { rows } = await h.pool.query(`select count(*)::int as n from cinder_events where subject = 'evtDup00002'`);
    expect(rows[0].n).toBe(0);
  });

  test("sign-ups through the auth server, importUsers and deleteUsers publish too", async () => {
    const auth = getAuth();
    const { user } = await signInAnonymously(auth);
    await until(() => eventsFor("auth.user.created", user.uid).length);
    await deleteUser(user);
    await until(() => eventsFor("auth.user.deleted", user.uid).length);

    const signUp = await api(h, "/sign-up/email", { body: { email: "evt.signup@example.test", password: "evt-pass-1", name: "" } });
    expect(signUp.res.status).toBe(200);
    const uid = signUp.json.user.id;
    await until(() => eventsFor("auth.user.created", uid).length);

    await h.admin.importUsers([{ uid: "evtImport001" }, { uid: "evtImport002" }]);
    await h.admin.deleteUsers(["evtImport001", "evtImport002", "neverThere01"]);
    await until(() => eventsFor("auth.user.deleted", "evtImport002").length);
    expect(eventsFor("auth.user.created", "evtImport001").length).toBe(1);
    expect(eventsFor("auth.user.deleted", "neverThere01").length).toBe(0);
  });
});

describe("blocking functions", () => {
  test("beforeCreate sees the new user and its changes are written; beforeSignIn sets session claims", async () => {
    answer = (event, req) =>
      event === "beforeCreate"
        ? { status: 200, body: { result: { displayName: `Hello ${req.user.email}`, customClaims: { tier: "gold" }, sessionClaims: { ignored: true } } } }
        : { status: 200, body: { result: { sessionClaims: { device: "web" } } } };
    hookCalls.length = 0;
    const r = await api(h, "/sign-up/email", {
      body: { email: "hooked@example.test", password: "hooked-pass-1", name: "" },
      headers: { "user-agent": "HookTest/1.0", "accept-language": "de-DE,de;q=0.9" },
    });
    expect(r.res.status).toBe(200);
    const uid = r.json.user.id;
    const create = hookCalls.find((c) => c.event === "beforeCreate")!;
    expect(create.req).toMatchObject({ providerId: "password", userAgent: "HookTest/1.0", locale: "de-DE", additionalUserInfo: { providerId: "password", isNewUser: true } });
    expect(create.req.user).toMatchObject({ uid, email: "hooked@example.test", emailVerified: false, disabled: false });
    expect(create.req.ipAddress).toBeTruthy();
    const signIn = hookCalls.find((c) => c.event === "beforeSignIn")!;
    expect(signIn.req.user.uid).toBe(uid);
    expect(signIn.req.additionalUserInfo?.isNewUser).toBe(true);

    const record = await h.admin.getUser(uid);
    expect(record.displayName).toBe("Hello hooked@example.test");
    expect(record.customClaims).toEqual({ tier: "gold" });
    const claims = await h.admin.verifyIdToken(await idTokenFor(h, r.token!));
    expect(claims.tier).toBe("gold");
    expect(claims.device).toBe("web");
    expect(claims.ignored).toBeUndefined();

    // A later sign-in is not new.
    hookCalls.length = 0;
    await api(h, "/sign-in/email", { body: { email: "hooked@example.test", password: "hooked-pass-1" } });
    expect(hookCalls.find((c) => c.event === "beforeSignIn")!.req.additionalUserInfo?.isNewUser).toBe(false);
  });

  test("a refusal fails the operation closed with auth/internal-error and the hook's message; nothing is created", async () => {
    answer = (event) =>
      event === "beforeCreate"
        ? { status: 403, body: { error: { status: "PERMISSION_DENIED", message: "Sign-ups from this domain are closed." } } }
        : { status: 200, body: { result: null } };
    const auth = getAuth();
    const err = await caught(signInAnonymously(auth));
    expect(err.code).toBe("auth/internal-error");
    expect(err.message).toContain("Sign-ups from this domain are closed.");
    expect(auth.currentUser).toBeNull();
    const r = await api(h, "/sign-up/email", { body: { email: "refused@example.test", password: "refused-pass-1", name: "" } });
    expect(r.res.status).toBe(403);
    expect((await h.pool.query(`select count(*)::int as n from "user" where email = 'refused@example.test'`)).rows[0].n).toBe(0);
  });

  test("beforeSignIn can refuse or disable; an unreachable host fails closed", async () => {
    await h.admin.createUser({ uid: "hookSignIn01", email: "signin.hook@example.test", password: "signin-pass-1" });
    const auth = getAuth();
    answer = (event) => (event === "beforeSignIn" ? { status: 403, body: { error: { status: "PERMISSION_DENIED", message: "Not today." } } } : { status: 200, body: { result: null } });
    const refused = await caught(signInWithEmailAndPassword(auth, "signin.hook@example.test", "signin-pass-1"));
    expect(refused.code).toBe("auth/internal-error");
    expect(refused.message).toContain("Not today.");

    answer = () => ({ status: 200, body: { result: { disabled: true } } });
    expect((await caught(signInWithEmailAndPassword(auth, "signin.hook@example.test", "signin-pass-1"))).code).toBe("auth/user-disabled");
    expect((await h.admin.getUser("hookSignIn01")).disabled).toBe(true);
    await h.admin.updateUser("hookSignIn01", { disabled: false });

    answer = () => ({ status: 200, body: { result: null } });
    const ok = await signInWithEmailAndPassword(auth, "signin.hook@example.test", "signin-pass-1");
    expect(ok.user.uid).toBe("hookSignIn01");
    await signOut(auth);

    const down = await startHarness({ blockingHooks: createBlockingHookClient({ url: "http://127.0.0.1:9", secret: SECRET, timeoutMs: 1000 }), onEvent: null });
    try {
      await down.admin.createUser({ uid: "downUser0001", email: "down@example.test", password: "down-pass-1" });
      const r = await api(down, "/sign-in/email", { body: { email: "down@example.test", password: "down-pass-1" } });
      expect(r.res.status).toBe(403);
      expect(r.json.code).toBe("BLOCKING_FUNCTION_ERROR_RESPONSE");
      expect(r.token).toBeNull();
    } finally {
      await down.close();
    }
  });
});
