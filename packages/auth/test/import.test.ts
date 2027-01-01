import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { FIREBASE_HASH_PREFIX, firebaseScryptHash } from "../src/firebase-scrypt";
import { importFirebaseUsers, type FirebaseExportUser } from "../src/import-firebase-users";
import { api, FB_PARAMS, idTokenFor, startHarness, type Harness } from "./helpers";

let h: Harness;
let exportFile: { users: FirebaseExportUser[] };

beforeAll(async () => {
  h = await startHarness();
  const salt1 = Buffer.from("salt-for-alice").toString("base64");
  const salt2 = Buffer.from("salt-for-bob").toString("base64");
  exportFile = {
    users: [
      {
        localId: "aliceFirebaseUid0000000001",
        email: "Alice@Example.com",
        emailVerified: true,
        passwordHash: await firebaseScryptHash("alice-password", salt1, FB_PARAMS),
        salt: salt1,
        displayName: "Alice",
        photoUrl: "https://img.test/alice.png",
        createdAt: "1600000000000",
        lastSignedInAt: "1700000000000",
        customAttributes: '{"admin":true}',
        providerUserInfo: [{ providerId: "password", rawId: "alice@example.com", email: "alice@example.com" }],
      },
      {
        localId: "bobFirebaseUid000000000002",
        email: "bob@example.com",
        emailVerified: true,
        passwordHash: await firebaseScryptHash("bob-password", salt2, FB_PARAMS),
        salt: salt2,
        createdAt: "1600000001000",
        providerUserInfo: [
          { providerId: "google.com", rawId: "109876543210987654321", email: "bob@example.com", displayName: "Bob" },
          { providerId: "password", rawId: "bob@example.com" },
        ],
      },
      { localId: "clientOnlyUid0000000000003", createdAt: "1600000002000" },
      { localId: "disabledUid000000000000004", email: "gone@example.com", disabled: true, phoneNumber: "+15555550123" },
      { localId: "dupEmailUid000000000000005", email: "alice@example.com" },
    ],
  };
});
afterAll(async () => {
  await h?.close();
});

describe("import-firebase-users", () => {
  test("imports users with the same uids, claims, providers and metadata", async () => {
    const r = await importFirebaseUsers(h.pool, exportFile);
    expect(r.users).toBe(5);
    expect(r.inserted).toBe(4);
    expect(r.passwords).toBe(2);
    expect(r.providerLinks).toBe(1);
    expect(r.skipped.map((s) => s.uid)).toEqual(["dupEmailUid000000000000005"]);

    const alice = await h.admin.getUser("aliceFirebaseUid0000000001");
    expect(alice.email).toBe("alice@example.com");
    expect(alice.displayName).toBe("Alice");
    expect(alice.customClaims).toEqual({ admin: true });
    expect(new Date(alice.metadata.creationTime).getTime()).toBe(1600000000000);
    expect(new Date(alice.metadata.lastSignInTime!).getTime()).toBe(1700000000000);
    expect(alice.providerData.map((p) => p.providerId)).toEqual(["password"]);

    const bob = await h.admin.getUserByEmail("bob@example.com");
    expect(bob.providerData.map((p) => p.providerId).sort()).toEqual(["google.com", "password"]);
    expect(bob.providerData.find((p) => p.providerId === "google.com")!.uid).toBe("109876543210987654321");

    const client = await h.admin.getUser("clientOnlyUid0000000000003");
    expect(client.email).toBeUndefined();
    expect(client.providerData).toEqual([]);

    const gone = await h.admin.getUser("disabledUid000000000000004");
    expect(gone.disabled).toBe(true);
    expect(gone.phoneNumber).toBe("+15555550123");
  });

  test("Firebase password works on first login and is re-hashed", async () => {
    const wrong = await api(h, "/sign-in/email", { body: { email: "alice@example.com", password: "nope-nope" } });
    expect(wrong.res.status).toBe(401);
    let stored = await h.pool.query(`select password from account where "userId" = $1`, ["aliceFirebaseUid0000000001"]);
    expect(stored.rows[0].password.startsWith(FIREBASE_HASH_PREFIX)).toBe(true);

    const ok = await api(h, "/sign-in/email", { body: { email: "alice@example.com", password: "alice-password" } });
    expect(ok.res.status).toBe(200);
    expect(ok.json.user.id).toBe("aliceFirebaseUid0000000001");
    const decoded = await h.admin.verifyIdToken(await idTokenFor(h, ok.token!));
    expect(decoded.admin).toBe(true);

    stored = await h.pool.query(`select password from account where "userId" = $1`, ["aliceFirebaseUid0000000001"]);
    expect(stored.rows[0].password.startsWith(FIREBASE_HASH_PREFIX)).toBe(false);
    const again = await api(h, "/sign-in/email", { body: { email: "alice@example.com", password: "alice-password" } });
    expect(again.res.status).toBe(200);
    const wrongAfter = await api(h, "/sign-in/email", { body: { email: "alice@example.com", password: "bob-password" } });
    expect(wrongAfter.res.status).toBe(401);
  });

  test("disabled imported users cannot sign in", async () => {
    const ct = await h.admin.createCustomToken("disabledUid000000000000004");
    expect((await api(h, "/custom-token/sign-in", { body: { token: ct } })).res.status).toBe(403);
  });

  test("re-running is idempotent and never overwrites a re-hashed password", async () => {
    const r = await importFirebaseUsers(h.pool, exportFile);
    expect(r.inserted).toBe(0);
    expect(r.updated).toBe(4);
    expect(r.providerLinks).toBe(0);
    expect(r.passwords).toBe(0);
    const counts = await h.pool.query(`select count(*)::int as n from account`);
    expect(counts.rows[0].n).toBe(3);
    const ok = await api(h, "/sign-in/email", { body: { email: "alice@example.com", password: "alice-password" } });
    expect(ok.res.status).toBe(200);
    const bob = await api(h, "/sign-in/email", { body: { email: "bob@example.com", password: "bob-password" } });
    expect(bob.res.status).toBe(200);
  });
});
