// beforeAuthStateChanged: a callback that throws blocks the sign-in (auth/login-blocked) or the sign-out, and the
// earlier callbacks get onAbort. Synthetic data only.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { _resetAuthInstances, beforeAuthStateChanged, configureWebAuth, getAuth, signInWithEmailAndPassword, signOut } from "../src/web";
import { startHarness, type Harness } from "./helpers";

let h: Harness;
const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};
async function codeOf(p: Promise<unknown>) {
  try {
    await p;
  } catch (e: any) {
    return e.code;
  }
  return "no-error";
}

beforeAll(async () => {
  h = await startHarness();
  _resetAuthInstances();
  configureWebAuth({ baseURL: h.baseURL, storage: mem(), autoRefresh: false });
  await h.admin.createUser({ uid: "beforeUser01", email: "before@example.test", password: "before-pass-1", emailVerified: false });
});
afterAll(async () => {
  _resetAuthInstances();
  await h?.close();
});

describe("beforeAuthStateChanged", () => {
  test("a throwing callback blocks the sign-in, ends its session and aborts the callbacks that ran", async () => {
    const auth = getAuth();
    const seen: (string | null)[] = [];
    let aborted = 0;
    const offFirst = beforeAuthStateChanged(auth, (u) => void seen.push(u?.uid ?? null), () => aborted++);
    const offBlock = beforeAuthStateChanged(auth, (u) => {
      if (u && !u.emailVerified) throw new Error("verify your email first");
    });
    expect(await codeOf(signInWithEmailAndPassword(auth, "before@example.test", "before-pass-1"))).toBe("auth/login-blocked");
    expect(auth.currentUser).toBeNull();
    expect(seen).toEqual(["beforeUser01"]);
    expect(aborted).toBe(1);
    // The blocked sign-in's session was ended on the server.
    const { rows } = await h.pool.query(`select count(*)::int as n from session where "userId" = 'beforeUser01'`);
    expect(rows[0].n).toBe(0);

    offBlock();
    const cred = await signInWithEmailAndPassword(auth, "before@example.test", "before-pass-1");
    expect(auth.currentUser?.uid).toBe(cred.user.uid);

    // Blocking a sign-out keeps the user signed in.
    const offStay = beforeAuthStateChanged(auth, (u) => {
      if (!u) throw new Error("stay");
    });
    expect(await codeOf(signOut(auth))).toBe("auth/login-blocked");
    expect(auth.currentUser?.uid).toBe("beforeUser01");
    offStay();
    await signOut(auth);
    expect(auth.currentUser).toBeNull();
    offFirst();
  });
});
