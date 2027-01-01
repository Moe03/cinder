/**
 * Firebase's modified scrypt password hash (https://github.com/firebase/scrypt).
 *
 * hash = AES-256-CTR(key = scrypt(password, salt || saltSeparator, N = 2^memCost, r = rounds, p = 1, dkLen = 32),
 *                    iv = 16 zero bytes, plaintext = signerKey)
 *
 * All inputs from a `firebase auth:export` file and the project's "Password hash parameters"
 * (Firebase console > Authentication > Users > menu > Password hash parameters) are base64.
 * Server only (uses node:crypto).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";

export interface FirebaseScryptParams {
  /** base64_signer_key */
  signerKey: string;
  /** base64_salt_separator */
  saltSeparator: string;
  /** rounds (r), usually 8 */
  rounds: number;
  /** mem_cost (log2 N), usually 14 */
  memCost: number;
}

/** Prefix used in the Better Auth `account.password` column for a not-yet-migrated Firebase hash. */
export const FIREBASE_HASH_PREFIX = "firebase-scrypt$";

export function firebaseScryptParamsFromEnv(env: Record<string, string | undefined> = process.env): FirebaseScryptParams | null {
  const signerKey = env.FIREBASE_SCRYPT_SIGNER_KEY;
  const saltSeparator = env.FIREBASE_SCRYPT_SALT_SEPARATOR;
  if (!signerKey || saltSeparator === undefined) return null;
  return {
    signerKey,
    saltSeparator,
    rounds: Number(env.FIREBASE_SCRYPT_ROUNDS || 8),
    memCost: Number(env.FIREBASE_SCRYPT_MEM_COST || 14),
  };
}

function scrypt(password: Uint8Array, salt: Uint8Array, N: number, r: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, 32, { N, r, p: 1, maxmem: 256 * N * r + 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(new Uint8Array(key))
    );
  });
}

/** Computes the base64 Firebase password hash. Used by tests and by the verifier. */
export async function firebaseScryptHash(password: string, saltB64: string, params: FirebaseScryptParams): Promise<string> {
  const bytes = (b64: string) => new Uint8Array(Buffer.from(b64, "base64"));
  const salt = new Uint8Array([...bytes(saltB64), ...bytes(params.saltSeparator)]);
  const key = await scrypt(new TextEncoder().encode(password), salt, 2 ** params.memCost, params.rounds);
  const cipher = createCipheriv("aes-256-ctr", key, new Uint8Array(16));
  const out = new Uint8Array([...cipher.update(bytes(params.signerKey)), ...cipher.final()]);
  return Buffer.from(out).toString("base64");
}

export async function verifyFirebaseScrypt(
  password: string,
  hashB64: string,
  saltB64: string,
  params: FirebaseScryptParams
): Promise<boolean> {
  const expected = new Uint8Array(Buffer.from(hashB64, "base64"));
  const actual = new Uint8Array(Buffer.from(await firebaseScryptHash(password, saltB64, params), "base64"));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Packs an exported Firebase hash for storage in `account.password` (verified with the server's FIREBASE_SCRYPT_* params). */
export function packFirebaseHash(passwordHashB64: string, saltB64: string): string {
  return `${FIREBASE_HASH_PREFIX}${passwordHashB64}$${saltB64}`;
}

export interface UnpackedFirebaseHash {
  hash: string;
  salt: string;
  /** Present for hashes imported with admin importUsers(): the parameters travel with the hash. */
  params?: FirebaseScryptParams;
}

/**
 * Packs a hash with its own Firebase scrypt parameters (admin importUsers). The signer key is stored encrypted
 * with a key derived from the auth secret, so imported users sign in without FIREBASE_SCRYPT_* on the server, and
 * the database alone does not reveal it.
 */
export function packFirebaseHashWithParams(passwordHashB64: string, saltB64: string, params: FirebaseScryptParams, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", paramKey(secret), iv);
  const enc = Buffer.concat([cipher.update(Buffer.from(params.signerKey, "base64")), cipher.final(), cipher.getAuthTag()]);
  const key = Buffer.concat([iv, enc]).toString("base64url");
  const sep = Buffer.from(params.saltSeparator, "base64").toString("base64url");
  return `${FIREBASE_HASH_PREFIX}v2$${params.rounds}$${params.memCost}$${sep}$${key}$${passwordHashB64}$${saltB64}`;
}

function paramKey(secret: string): Buffer {
  return createHash("sha256").update("cinder-firebase-scrypt-key-v1\u0000" + secret).digest();
}

export function unpackFirebaseHash(stored: string, secret?: string): UnpackedFirebaseHash | null {
  if (!stored.startsWith(FIREBASE_HASH_PREFIX)) return null;
  const parts = stored.slice(FIREBASE_HASH_PREFIX.length).split("$");
  if (parts[0] === "v2") {
    const [, rounds, memCost, sep, key, hash, salt] = parts;
    if (!rounds || !memCost || sep === undefined || !key || !hash || salt === undefined || !secret) return null;
    try {
      const raw = Buffer.from(key, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", paramKey(secret), raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(raw.length - 16));
      const signer = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]);
      return {
        hash,
        salt,
        params: {
          signerKey: signer.toString("base64"),
          saltSeparator: Buffer.from(sep, "base64url").toString("base64"),
          rounds: Number(rounds),
          memCost: Number(memCost),
        },
      };
    } catch {
      return null;
    }
  }
  const [hash, salt] = parts;
  if (!hash || salt === undefined) return null;
  return { hash, salt };
}

// ---------------------------------------------------------------- standard scrypt (importUsers STANDARD_SCRYPT)

export const STANDARD_SCRYPT_PREFIX = "std-scrypt$";

export interface StandardScryptParams {
  /** CPU/memory cost N (a power of two). */
  memoryCost: number;
  /** Block size r. */
  blockSize: number;
  /** Parallelization p. */
  parallelization: number;
  /** Key length in bytes. */
  derivedKeyLength: number;
}

export function packStandardScrypt(hashB64: string, saltB64: string, p: StandardScryptParams): string {
  return `${STANDARD_SCRYPT_PREFIX}${p.memoryCost}$${p.blockSize}$${p.parallelization}$${p.derivedKeyLength}$${hashB64}$${saltB64}`;
}

/** null: not a standard scrypt hash. */
export async function verifyStandardScrypt(password: string, stored: string): Promise<boolean | null> {
  if (!stored.startsWith(STANDARD_SCRYPT_PREFIX)) return null;
  const [N, r, p, len, hash, salt] = stored.slice(STANDARD_SCRYPT_PREFIX.length).split("$");
  const n = Number(N);
  const rr = Number(r);
  const pp = Number(p);
  const dk = Number(len);
  if (![n, rr, pp, dk].every((x) => Number.isInteger(x) && x > 0) || !hash || salt === undefined) return false;
  const expected = Buffer.from(hash, "base64");
  const actual: Buffer = await new Promise((resolve, reject) =>
    scryptCb(password, Buffer.from(salt, "base64"), dk, { N: n, r: rr, p: pp, maxmem: 256 * n * rr * pp + 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key)
    )
  );
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
