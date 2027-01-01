import { describe, expect, test } from "bun:test";
import { canonicalBucketName, DEFAULT_CAPABILITY_PREFIX, DEFAULT_PREFIX, expandPrefix, parsePrefixedKey } from "../src/layout";
import { encodeKeyPath, guessContentType, normalizeKey } from "../src/paths";

describe("bucket names and key layout", () => {
  test("canonicalBucketName: gs://, (default), aliases, validation", () => {
    const o = { defaultBucket: "my-app.appspot.com", aliases: { "my-app.firebasestorage.app": "my-app.appspot.com" } };
    expect(canonicalBucketName("gs://media", o)).toBe("media");
    expect(canonicalBucketName("(default)", o)).toBe("my-app.appspot.com");
    expect(canonicalBucketName(undefined, o)).toBe("my-app.appspot.com");
    expect(canonicalBucketName("my-app.firebasestorage.app", o)).toBe("my-app.appspot.com");
    expect(() => canonicalBucketName(undefined, {})).toThrow(/defaultBucket/);
    for (const bad of ["../x", "a", "A-Upper", "a/b", "-lead"]) expect(() => canonicalBucketName(bad, o)).toThrow();
  });

  test("prefix templates expand and parse back", () => {
    expect(expandPrefix(DEFAULT_PREFIX, "media")).toBe("media/");
    expect(expandPrefix(DEFAULT_CAPABILITY_PREFIX, "media")).toBe("_cap/media/");
    expect(expandPrefix("tenants/x/{bucket}/", "media")).toBe("tenants/x/media/");
    expect(parsePrefixedKey(DEFAULT_PREFIX, "media/a/b.png")).toEqual({ bucket: "media", rest: "a/b.png" });
    expect(parsePrefixedKey("tenants/x/{bucket}/", "tenants/x/media/a.png")).toEqual({ bucket: "media", rest: "a.png" });
    expect(parsePrefixedKey("", "a.png", "only-one")).toEqual({ bucket: "only-one", rest: "a.png" });
    expect(parsePrefixedKey("tenants/x/{bucket}/", "other/media/a.png")).toBeNull();
  });

  test("object names: normalised, encoded per segment, content types guessed", () => {
    expect(normalizeKey("/a\\b/c")).toBe("a/b/c"); // "a//b" stays: Cloud Storage allows empty segments
    expect(() => normalizeKey("a/../b")).toThrow();
    expect(() => normalizeKey("a\u0000b")).toThrow();
    expect(encodeKeyPath("a b/c+d/e%f")).toBe("a%20b/c%2Bd/e%25f");
    expect(guessContentType("x.PNG")).toBe("image/png");
    expect(guessContentType("x.unknownext")).toBeUndefined();
  });
});
