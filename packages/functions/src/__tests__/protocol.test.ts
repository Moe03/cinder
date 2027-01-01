// Unit tests: callable encoding, HttpsError, the definition collector, the import rewriter, blocking response checks.
import { describe, expect, test } from "bun:test";
import { validateBlockingResponse } from "../auth-triggers";
import { collectFunctions } from "../definitions";
import { ERROR_CODE_STATUS, HttpsError } from "../errors";
import { parseBody, parseQuery } from "../express";
import { decode, encode, encodeClient } from "../serializer";
import { detectRootApi, rewriteSpecifiers } from "../shim";
import * as v1 from "../v1/index";
import * as v2 from "../v2/index";

describe("callable serializer", () => {
  test("encodes like firebase-functions and @firebase/functions", () => {
    expect(encode({ a: 1, b: [true, "x", null, undefined], c: new Number(3) })).toEqual({ a: 1, b: [true, "x", null, null], c: 3 });
    expect(encode(undefined)).toBeNull();
    expect(() => encode(NaN)).toThrow(/cannot be encoded/);
    expect(() => encode(Symbol("s"))).toThrow(/cannot be encoded/);
    const d = new Date("2026-01-02T03:04:05.000Z");
    expect(encodeClient({ d })).toEqual({ d: "2026-01-02T03:04:05.000Z" });
    expect(encode({ d })).toEqual({ d: {} }); // firebase-functions server behaviour
  });

  test("decodes protobuf Int64Value / UInt64Value wrappers", () => {
    expect(decode({ n: { "@type": "type.googleapis.com/google.protobuf.Int64Value", value: "42" } })).toEqual({ n: 42 });
    expect(decode([{ "@type": "type.googleapis.com/google.protobuf.UInt64Value", value: "7" }])).toEqual([7]);
    expect(() => decode({ "@type": "type.googleapis.com/google.protobuf.Int64Value", value: "x" })).toThrow();
  });
});

describe("HttpsError", () => {
  test("codes, HTTP statuses and the wire shape", () => {
    const e = new HttpsError("permission-denied", "no", { field: "x" });
    expect(e.httpErrorCode).toEqual({ canonicalName: "PERMISSION_DENIED", status: 403 });
    expect(e.toJSON()).toEqual({ status: "PERMISSION_DENIED", message: "no", details: { field: "x" } });
    expect(new HttpsError("internal", "x").toJSON()).toEqual({ status: "INTERNAL", message: "x" });
    expect(() => new HttpsError("nope" as any, "x")).toThrow(/Unknown error code/);
    expect(ERROR_CODE_STATUS["failed-precondition"].status).toBe(400);
    expect(ERROR_CODE_STATUS["resource-exhausted"].status).toBe(429);
    expect(ERROR_CODE_STATUS.unauthenticated.status).toBe(401);
  });
});

describe("request parsing", () => {
  test("query strings and bodies by content type", () => {
    expect(parseQuery("a=1&b=2&a=3&c=")).toEqual({ a: ["1", "3"], b: "2", c: "" });
    expect(parseBody("application/json; charset=utf-8", Buffer.from('{"x":1}'))).toEqual({ x: 1 });
    expect(parseBody("application/x-www-form-urlencoded", Buffer.from("x=1&y=two"))).toEqual({ x: "1", y: "two" });
    expect(parseBody("text/plain", Buffer.from("hi"))).toBe("hi");
    expect(Buffer.isBuffer(parseBody("application/octet-stream", Buffer.from([1, 2])))).toBe(true);
    expect(() => parseBody("application/json", Buffer.from("{bad"))).toThrow(/invalid JSON/);
  });
});

describe("collectFunctions", () => {
  test("names by export, groups with '-', walks CommonJS default once", () => {
    const hello = v2.https.onRequest((_req, res) => void res.send("hi"));
    const ping = v2.https.onCall(() => "pong");
    const trig = v1.firestore.document("a/{id}").onCreate(() => {});
    const mod = { hello, admin: { ping, deep: { trig } }, notAFunction: 3, default: { hello } };
    const got = collectFunctions(mod).map((f) => `${f.name}:${f.def.__docstoreTrigger}`);
    expect(got).toEqual(["hello:https", "admin-ping:callable", "admin-deep-trig:document"]);
  });

  test("an explicit name on a trigger wins; duplicate names are refused", () => {
    const a = v2.firestore.onDocumentCreated({ document: "x/{id}", name: "cursorName" }, () => {});
    expect(collectFunctions({ a }).map((f) => f.name)).toEqual(["cursorName"]);
    const b = v2.firestore.onDocumentCreated({ document: "y/{id}", name: "cursorName" }, () => {});
    expect(() => collectFunctions({ a, b })).toThrow(/two functions are named cursorName/);
  });
});

describe("firebase-functions import rewriting", () => {
  const targets = { "firebase-functions": "/c/v1/index.ts", "firebase-functions/v2/https": "/c/v2/https.ts", "firebase-admin/app": "/c/app.ts" };
  test("rewrites import, export-from, require and dynamic import; leaves the rest", () => {
    const src = [
      `import * as functions from "firebase-functions";`,
      `import { onCall } from 'firebase-functions/v2/https';`,
      `export { onRequest } from "firebase-functions/v2/https";`,
      `const admin = require("firebase-admin/app");`,
      `const m = await import("firebase-functions");`,
      `import "firebase-functions";`,
      `import x from "firebase-functions/v2/alerts";`,
      'const s = "say firebase-functions in a string";',
      "const t = `firebase-functions`;",
    ].join("\n");
    const out = rewriteSpecifiers(src, targets).split("\n");
    expect(out[0]).toBe(`import * as functions from "/c/v1/index.ts";`);
    expect(out[1]).toBe(`import { onCall } from '/c/v2/https.ts';`);
    expect(out[2]).toBe(`export { onRequest } from "/c/v2/https.ts";`);
    expect(out[3]).toBe(`const admin = require("/c/app.ts");`);
    expect(out[4]).toBe(`const m = await import("/c/v1/index.ts");`);
    expect(out[5]).toBe(`import "/c/v1/index.ts";`);
    expect(out[6]).toBe(`import x from "firebase-functions/v2/alerts";`); // not mapped
    expect(out[7]).toBe('const s = "say firebase-functions in a string";');
    expect(out[8]).toBe("const t = `firebase-functions`;");
  });

  test("the root API follows the folder's firebase-functions version", () => {
    const fx = `${import.meta.dir}/fixtures/mixed`;
    expect(detectRootApi(fx)).toBe("v1"); // "firebase-functions": "^4.9.0"
    expect(detectRootApi(`${import.meta.dir}/fixtures/no-such-folder`)).toBe("v2");
  });
});

describe("blocking responses", () => {
  test("Firebase's checks", () => {
    expect(validateBlockingResponse("beforeCreate", undefined)).toBeNull();
    expect(validateBlockingResponse("beforeCreate", { displayName: "A", ignored: 1 } as any)).toEqual({ displayName: "A" });
    expect(() => validateBlockingResponse("beforeCreate", { sessionClaims: { a: 1 } })).toThrow(/sessionClaims/);
    expect(validateBlockingResponse("beforeSignIn", { sessionClaims: { a: 1 } })).toEqual({ sessionClaims: { a: 1 } });
    expect(() => validateBlockingResponse("beforeSignIn", { customClaims: { exp: 1 } })).toThrow(/reserved/);
    expect(() => validateBlockingResponse("beforeSignIn", { customClaims: { big: "x".repeat(1001) } })).toThrow(/1000 characters/);
  });
});
