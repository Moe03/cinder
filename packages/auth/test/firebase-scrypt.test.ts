import { describe, expect, test } from "bun:test";
import {
  firebaseScryptHash,
  firebaseScryptParamsFromEnv,
  packFirebaseHash,
  unpackFirebaseHash,
  verifyFirebaseScrypt,
} from "../src/firebase-scrypt";
import { FB_PARAMS } from "./helpers";

describe("firebase scrypt", () => {
  test("matches the published firebase/scrypt test vector", async () => {
    const hash = await firebaseScryptHash("user1password", "42xEC+ixf3L2lw==", FB_PARAMS);
    expect(hash).toBe("lSrfV15cpx95/sZS2W9c9Kp6i/LVgQNDNC/qzrCnh1SAyZvqmZqAjTdn3aoItz+VHjoZilo78198JAdRuid5lQ==");
  });

  test("verifies the right password and rejects others", async () => {
    const salt = Buffer.from("synthetic-salt-1").toString("base64");
    const hash = await firebaseScryptHash("correct horse", salt, FB_PARAMS);
    expect(await verifyFirebaseScrypt("correct horse", hash, salt, FB_PARAMS)).toBe(true);
    expect(await verifyFirebaseScrypt("correct horsE", hash, salt, FB_PARAMS)).toBe(false);
    expect(await verifyFirebaseScrypt("correct horse", hash, Buffer.from("other").toString("base64"), FB_PARAMS)).toBe(false);
    expect(await verifyFirebaseScrypt("correct horse", hash, salt, { ...FB_PARAMS, rounds: 4 })).toBe(false);
  });

  test("accepts url-safe base64 as exported by some tools", async () => {
    const salt = "42xEC+ixf3L2lw==";
    const hash = await firebaseScryptHash("user1password", salt, FB_PARAMS);
    const urlSafe = hash.replace(/\+/g, "-").replace(/\//g, "_");
    expect(await verifyFirebaseScrypt("user1password", urlSafe, salt, FB_PARAMS)).toBe(true);
  });

  test("pack / unpack and env parsing", () => {
    expect(unpackFirebaseHash(packFirebaseHash("h==", "s=="))).toEqual({ hash: "h==", salt: "s==" });
    expect(unpackFirebaseHash("salt:hash")).toBeNull();
    expect(firebaseScryptParamsFromEnv({})).toBeNull();
    expect(
      firebaseScryptParamsFromEnv({ FIREBASE_SCRYPT_SIGNER_KEY: "k", FIREBASE_SCRYPT_SALT_SEPARATOR: "Bw==", FIREBASE_SCRYPT_ROUNDS: "8", FIREBASE_SCRYPT_MEM_COST: "14" })
    ).toEqual({ signerKey: "k", saltSeparator: "Bw==", rounds: 8, memCost: 14 });
  });
});
