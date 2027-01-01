// Admin user management beyond single users: paging, bulk get/delete, provider lookups, importUsers with password
// hashes. Synthetic data only.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { scryptSync } from "node:crypto";
import { firebaseScryptHash } from "../src/firebase-scrypt";
import { api, FB_PARAMS, startHarness, type Harness } from "./helpers";

let h: Harness;

async function codeOf(p: Promise<unknown>) {
  try {
    await p;
  } catch (e: any) {
    return e.code;
  }
  return "no-error";
}

beforeAll(async () => {
  // No FIREBASE_SCRYPT_* on this server: importUsers hashes carry their own parameters.
  h = await startHarness({ firebaseScrypt: null });
});
afterAll(async () => {
  await h?.close();
});

describe("listUsers", () => {
  test("pages over 2,500 imported users with no duplicates and no gaps", async () => {
    const uids = Array.from({ length: 2500 }, (_, i) => `bulk${String(i).padStart(5, "0")}`);
    const batches = [];
    for (let i = 0; i < uids.length; i += 1000) {
      batches.push(uids.slice(i, i + 1000).map((uid) => ({ uid, email: `${uid}@example.test`, displayName: `User ${uid}` })));
    }
    for (const b of batches) expect((await h.admin.importUsers(b)).successCount).toBe(b.length);

    const seen: string[] = [];
    let pageToken: string | undefined;
    let pages = 0;
    do {
      const page = await h.admin.listUsers(1000, pageToken);
      pages++;
      expect(page.users.length).toBeLessThanOrEqual(1000);
      seen.push(...page.users.map((u) => u.uid));
      pageToken = page.pageToken;
    } while (pageToken);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(seen.length);
    for (const uid of uids) expect(seen).toContain(uid);
    expect((await h.admin.listUsers(2)).users.map((u) => u.email)).toEqual(["bulk00000@example.test", "bulk00001@example.test"]);
  }, 60_000); // 2,500 imports plus three pages: well past bun's 5 s default on a loaded machine

  test("argument checks", async () => {
    expect(await codeOf(h.admin.listUsers(1001))).toBe("auth/argument-error");
    expect(await codeOf(h.admin.listUsers(0))).toBe("auth/argument-error");
    expect(await codeOf(h.admin.listUsers(10, ""))).toBe("auth/invalid-page-token");
    expect(await codeOf(h.admin.listUsers(10, "x".repeat(129)))).toBe("auth/invalid-page-token");
  });

  test("the page token is the last uid of the page, and any uid starts a page after it (firebase-admin listUsers(n, uid))", async () => {
    const p = `pt${Date.now().toString(36)}`;
    for (const s of ["a", "b", "c", "d"]) await h.admin.createUser({ uid: `${p}-${s}` });
    const first = await h.admin.listUsers(2, `${p}-a`);
    expect(first.users.map((u) => u.uid)).toEqual([`${p}-b`, `${p}-c`]);
    expect(first.pageToken).toBe(`${p}-c`);
    expect((await h.admin.listUsers(1, first.pageToken)).users.map((u) => u.uid)).toEqual([`${p}-d`]);
  });

  test("a full page has a page token even when no user follows it, as in Firebase; the next page is empty", async () => {
    // "~" sorts after every generated uid, so these two are the last users.
    const p = `~zz${Date.now().toString(36)}`;
    for (const s of ["a", "b"]) await h.admin.createUser({ uid: `${p}-${s}` });
    const full = await h.admin.listUsers(2, `${p}-`);
    expect(full.users.map((u) => u.uid)).toEqual([`${p}-a`, `${p}-b`]);
    expect(full.pageToken).toBe(`${p}-b`);
    expect(await h.admin.listUsers(2, full.pageToken)).toEqual({ users: [] });
    expect((await h.admin.listUsers(3, `${p}-`)).pageToken).toBeUndefined();
  });
});

describe("getUsers / deleteUsers / lookups", () => {
  test("getUsers by uid, email, phone and provider, with notFound", async () => {
    await h.admin.createUser({ uid: "lookup00001", email: "lookup1@example.test", phoneNumber: "+15555550301" });
    await h.admin.importUsers([{ uid: "lookup00002", email: "lookup2@example.test", providerData: [{ uid: "gh-777", providerId: "github.com", email: "lookup2@example.test" }] }]);
    const r = await h.admin.getUsers([
      { uid: "lookup00001" },
      { email: "lookup2@example.test" },
      { phoneNumber: "+15555550301" },
      { providerId: "github.com", providerUid: "gh-777" },
      { uid: "missing0001" },
      { providerId: "google.com", providerUid: "nobody" },
    ]);
    expect(r.users.map((u) => u.uid).sort()).toEqual(["lookup00001", "lookup00002"]);
    expect(r.notFound).toEqual([{ uid: "missing0001" }, { providerId: "google.com", providerUid: "nobody" }]);
    expect((await h.admin.getUserByProviderUid("github.com", "gh-777")).uid).toBe("lookup00002");
    expect((await h.admin.getUser("lookup00002")).providerData).toMatchObject([{ uid: "gh-777", providerId: "github.com" }]);
    expect(await codeOf(h.admin.getUserByProviderUid("github.com", "gh-000"))).toBe("auth/user-not-found");
    expect(await codeOf(h.admin.getUserByPhoneNumber("12345"))).toBe("auth/invalid-phone-number");
    expect(await codeOf(h.admin.getUsers(Array.from({ length: 101 }, (_, i) => ({ uid: `u${i}` }))))).toBe("auth/maximum-user-count-exceeded");
  });

  test("deleteUsers: missing users count as deleted, a bad uid fails at its index", async () => {
    await h.admin.createUser({ uid: "deleteMe0001" });
    await h.admin.createUser({ uid: "deleteMe0002" });
    const r = await h.admin.deleteUsers(["deleteMe0001", "", "deleteMe0002", "neverExisted"]);
    expect(r.successCount).toBe(3);
    expect(r.failureCount).toBe(1);
    expect(r.errors.map((e) => [e.index, e.error.code])).toEqual([[1, "auth/invalid-uid"]]);
    expect(await codeOf(h.admin.getUser("deleteMe0001"))).toBe("auth/user-not-found");
    expect(await codeOf(h.admin.getUser("deleteMe0002"))).toBe("auth/user-not-found");
  });
});

describe("importUsers with password hashes", () => {
  const FB_KEY = Buffer.from(FB_PARAMS.signerKey, "base64");
  const FB_SEP = Buffer.from(FB_PARAMS.saltSeparator, "base64");

  test("Firebase SCRYPT: the user signs in with the original password, then the hash is replaced", async () => {
    const salt = Buffer.from("42xEC+ixf3L2lw==", "base64");
    const hash = Buffer.from(await firebaseScryptHash("original-password-1", salt.toString("base64"), FB_PARAMS), "base64");
    const r = await h.admin.importUsers(
      [{ uid: "scryptUser01", email: "scrypt@example.test", passwordHash: hash, passwordSalt: salt, customClaims: { plan: "pro" } }],
      { hash: { algorithm: "SCRYPT", key: FB_KEY, saltSeparator: FB_SEP, rounds: 8, memoryCost: 14 } }
    );
    expect(r).toEqual({ successCount: 1, failureCount: 0, errors: [] });
    const stored = (await h.pool.query(`select password from account where "userId" = 'scryptUser01'`)).rows[0].password as string;
    expect(stored.startsWith("firebase-scrypt$v2$")).toBe(true);
    // The signer key is not stored in the clear.
    expect(stored).not.toContain(FB_PARAMS.signerKey);

    expect((await api(h, "/sign-in/email", { body: { email: "scrypt@example.test", password: "wrong-password" } })).res.status).toBe(401);
    const ok = await api(h, "/sign-in/email", { body: { email: "scrypt@example.test", password: "original-password-1" } });
    expect(ok.res.status).toBe(200);
    const rehashed = (await h.pool.query(`select password from account where "userId" = 'scryptUser01'`)).rows[0].password as string;
    expect(rehashed.startsWith("firebase-scrypt$")).toBe(false);
    expect((await api(h, "/sign-in/email", { body: { email: "scrypt@example.test", password: "original-password-1" } })).res.status).toBe(200);
    expect((await h.admin.getUser("scryptUser01")).customClaims).toEqual({ plan: "pro" });
  });

  test("STANDARD_SCRYPT", async () => {
    const salt = Buffer.from("standard-salt");
    const hash = scryptSync("standard-password-1", salt, 64, { N: 16384, r: 8, p: 1 });
    const r = await h.admin.importUsers([{ uid: "stdScrypt001", email: "std@example.test", passwordHash: hash, passwordSalt: salt }], {
      hash: { algorithm: "STANDARD_SCRYPT", memoryCost: 16384, blockSize: 8, parallelization: 1, derivedKeyLength: 64 },
    });
    expect(r.successCount).toBe(1);
    expect((await api(h, "/sign-in/email", { body: { email: "std@example.test", password: "standard-password-1" } })).res.status).toBe(200);
  });

  test("hash option and per-user errors", async () => {
    const hash = Buffer.from("x");
    expect(await codeOf(h.admin.importUsers([{ uid: "noHashOpts01", passwordHash: hash }]))).toBe("auth/missing-hash-algorithm");
    expect(await codeOf(h.admin.importUsers([{ uid: "noHashOpts01", passwordHash: hash }], { hash: { algorithm: "MD5" } }))).toBe("auth/invalid-hash-algorithm");
    expect(await codeOf(h.admin.importUsers([{ uid: "noHashOpts01", passwordHash: hash }], { hash: { algorithm: "SCRYPT", key: FB_KEY, rounds: 9, memoryCost: 14 } }))).toBe(
      "auth/invalid-hash-rounds"
    );
    const r = await h.admin.importUsers([
      { uid: "okImport0001", email: "ok.import@example.test" },
      { uid: "badEmail0001", email: "not-an-email" },
      { uid: "dupEmail0001", email: "ok.import@example.test" },
    ]);
    expect(r.successCount).toBe(1);
    expect(r.errors.map((e) => [e.index, e.error.code])).toEqual([
      [1, "auth/invalid-email"],
      [2, "auth/email-already-exists"],
    ]);
    // Importing again overwrites by uid.
    await h.admin.importUsers([{ uid: "okImport0001", email: "ok.import@example.test", displayName: "Renamed", disabled: true }]);
    const u = await h.admin.getUser("okImport0001");
    expect(u.displayName).toBe("Renamed");
    expect(u.disabled).toBe(true);
  });

  test("each provider keeps its own profile and the imported order (firebase-admin providerData)", async () => {
    const photo = "https://example.test/p.png";
    const r = await h.admin.importUsers([
      {
        uid: "profileImp01",
        email: "profile.imp@example.test",
        displayName: "User Name",
        photoURL: photo,
        phoneNumber: "+15550001111",
        providerData: [
          { uid: "fb-1", providerId: "facebook.com", displayName: "Facebook Name", email: "profile.imp@example.test", photoURL: photo + "?fb" },
          { uid: "tw-1", providerId: "twitter.com", displayName: "Twitter Name", photoURL: photo + "?tw" },
        ],
      },
    ]);
    expect(r.successCount).toBe(1);
    const u = await h.admin.getUser("profileImp01");
    expect(u.providerData.map((p) => p.toJSON())).toEqual([
      { uid: "fb-1", displayName: "Facebook Name", email: "profile.imp@example.test", photoURL: photo + "?fb", providerId: "facebook.com" },
      { uid: "tw-1", displayName: "Twitter Name", photoURL: photo + "?tw", providerId: "twitter.com" },
      { uid: "+15550001111", phoneNumber: "+15550001111", providerId: "phone" },
    ]);
    // updateUser providerToLink stores the linked identity's profile too.
    await h.admin.updateUser("profileImp01", { providerToLink: { providerId: "google.com", uid: "g-1", displayName: "Google Name", email: "g@example.test" } });
    const g = (await h.admin.getUser("profileImp01")).providerData.find((p) => p.providerId === "google.com")!;
    expect(g.toJSON()).toEqual({ uid: "g-1", displayName: "Google Name", email: "g@example.test", providerId: "google.com" });
  });
});
