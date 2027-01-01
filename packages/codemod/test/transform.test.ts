// transformSource on small inputs, with a fixed export table (no module resolution), so every rule is pinned.
import { describe, expect, test } from "bun:test";
import type { ModuleExports } from "../src/exports";
import { moduleTable } from "../src/map";
import { transformSource, type TransformOptions } from "../src/transform";

const ex = (...names: string[]): ModuleExports => ({ resolved: true, names: new Set(names) });
const EXPORTS = new Map<string, ModuleExports>([
  ["@cinderdb/web/app", ex("initializeApp", "getApp", "getApps", "deleteApp", "FirebaseApp")],
  ["@cinderdb/web", ex("getFirestore", "doc", "collection", "getDoc", "setDoc", "onSnapshot", "query", "where", "connectFirestoreEmulator", "DocumentData", "Timestamp")],
  ["@cinderdb/web/lite", ex("getFirestore", "doc", "getDoc")],
  ["@cinderdb/auth/web", ex("getAuth", "signInWithEmailAndPassword", "User", "GoogleAuthProvider")],
  ["@cinderdb/storage/web", ex("getStorage", "ref", "uploadBytes", "getDownloadURL")],
  ["@cinderdb/switch", ex("default", "initializeApp", "firestore", "auth", "credential")],
  ["@cinderdb/switch/app", ex("initializeApp", "getApps", "cert")],
  ["@cinderdb/switch/firestore", ex("getFirestore", "FieldValue", "Timestamp")],
  ["@cinderdb/switch/auth", ex("getAuth")],
  ["@cinderdb/storage/firebase-admin", ex("getStorage")],
  ["@cinderdb/triggers", ex("onDocumentCreated", "onDocumentWritten", "onSchedule")],
  ["@cinderdb/compat/app", { resolved: false, names: new Set() }],
  ["@cinderdb/functions", { resolved: false, names: new Set() }],
]);
const opts = (over: Partial<TransformOptions> = {}): TransformOptions => ({ table: moduleTable("switch"), exports: EXPORTS, ...over });
const run = (code: string, over: Partial<TransformOptions> = {}, file = "src/x.ts") => transformSource(code, file, opts(over));

describe("import rewriting", () => {
  test("named imports that all exist move, quotes and formatting kept", () => {
    const r = run(`import { getFirestore, doc } from 'firebase/firestore'; // db\nimport {getAuth} from "firebase/auth";\n`);
    expect(r.code).toBe(`import { getFirestore, doc } from '@cinderdb/web'; // db\nimport {getAuth} from "@cinderdb/auth/web";\n`);
    expect(r.unsupported).toEqual([]);
    expect([...r.cinderModules].sort()).toEqual(["@cinderdb/auth/web", "@cinderdb/web"]);
  });

  test("a mixed import is split, and every use of the unsupported name is reported with its line", () => {
    const code = `import { getFirestore, getAggregateFromServer, sum as total } from "firebase/firestore";\n\nconst db = getFirestore();\nawait getAggregateFromServer(q, { t: total("x") });\n`;
    const r = run(code);
    expect(r.code).toBe(`import { getFirestore } from "@cinderdb/web";\nimport { getAggregateFromServer, sum as total } from "firebase/firestore";\n\nconst db = getFirestore();\nawait getAggregateFromServer(q, { t: total("x") });\n`);
    const usage = r.unsupported.filter((f) => f.kind === "usage").map((f) => `${f.name}@${f.line}:${f.column}`);
    expect(usage).toEqual(["getAggregateFromServer@4:7", "sum@4:38"]);
    expect(r.unsupported.filter((f) => f.kind === "name").map((f) => f.name)).toEqual(["getAggregateFromServer", "sum"]);
  });

  test("with positionsIn output, findings point at the rewritten file", () => {
    const code = `import { getFirestore, loadBundle } from "firebase/firestore";\nloadBundle(getFirestore(), b);\n`;
    const r = run(code, { positionsIn: "output" });
    const lines = r.code.split("\n");
    for (const f of r.unsupported) expect(lines[f.line - 1].slice(f.column - 1)).toStartWith("loadBundle");
    expect(r.unsupported.map((f) => f.line)).toEqual([2, 3]);
  });

  test("type-only imports keep their modifier when split", () => {
    const r = run(`import type { DocumentData, Bundle } from "firebase/firestore";\n`);
    expect(r.code).toBe(`import type { DocumentData } from "@cinderdb/web";\nimport type { Bundle } from "firebase/firestore";\n`);
  });

  test("an import with nothing Cinder has stays as it is", () => {
    const code = `import { loadBundle } from "firebase/firestore";\nloadBundle(db, data);\n`;
    const r = run(code);
    expect(r.changed).toBe(false);
    expect(r.unsupported.map((f) => [f.kind, f.line])).toEqual([["name", 1], ["usage", 2]]);
  });

  test("namespace imports move only when every member used exists", () => {
    const ok = run(`import * as fs from "firebase/firestore";\nfs.getDoc(fs.doc(db, "a/b"));\nlet x: fs.DocumentData;\n`);
    expect(ok.code).toContain(`from "@cinderdb/web"`);
    const bad = run(`import * as fs from "firebase/firestore";\nfs.getDoc(fs.doc(db, "a/b"));\nfs.loadBundle(db, b);\n`);
    expect(bad.changed).toBe(false);
    expect(bad.unsupported).toEqual([expect.objectContaining({ kind: "member", name: "loadBundle", line: 3 })]);
  });

  test("side-effect imports, re-exports, require, dynamic import and import = require", () => {
    const code = [
      `import "firebase/auth";`,
      `export { getDoc } from "firebase/firestore";`,
      `export * from "firebase/storage";`,
      `const { getFirestore } = require("firebase-admin/firestore");`,
      `const m = await import("firebase/firestore/lite");`,
      `import auth = require("firebase-admin/auth");`,
      ``,
    ].join("\n");
    const r = run(code);
    expect(r.code).toBe(
      [
        `import "@cinderdb/auth/web";`,
        `export { getDoc } from "@cinderdb/web";`,
        `export * from "@cinderdb/storage/web";`,
        `const { getFirestore } = require("@cinderdb/switch/firestore");`,
        `const m = await import("@cinderdb/web/lite");`,
        `import auth = require("@cinderdb/switch/auth");`,
        ``,
      ].join("\n")
    );
    expect(r.warnings.map((w) => w.kind).sort()).toEqual(["dynamic", "dynamic"]);
  });

  test("a destructured require with an unsupported name is left and reported", () => {
    const r = run(`const { getFirestore, BundleBuilder } = require("firebase-admin/firestore");\n`);
    expect(r.changed).toBe(false);
    expect(r.unsupported).toEqual([expect.objectContaining({ name: "BundleBuilder", line: 1 })]);
  });

  test("modules without a Cinder replacement are reported with every call site", () => {
    const code = `import { getAnalytics, logEvent } from "firebase/analytics";\nconst a = getAnalytics(app);\nlogEvent(a, "x");\n`;
    const r = run(code);
    expect(r.changed).toBe(false);
    expect(r.unsupported.map((f) => `${f.kind}:${f.line}`)).toEqual(["module:1", "usage:2", "usage:3"]);
  });

  test("a mapped module whose Cinder package is not installed is reported, not rewritten", () => {
    const r = run(`import { onCall } from "firebase-functions/v2/https";\nexport const f = onCall(() => 1);\n`);
    expect(r.changed).toBe(false);
    expect(r.unsupported[0].message).toContain("@cinderdb/functions, which is not installed");
  });

  test("unknown firebase subpaths are reported", () => {
    const r = run(`import { x } from "firebase/does-not-exist";\n`);
    expect(r.unsupported[0].message).toContain("unknown Firebase module");
  });

  test("caveats are warnings at each use", () => {
    const r = run(`import { getFirestore, connectFirestoreEmulator } from "firebase/firestore";\nconnectFirestoreEmulator(getFirestore(), "localhost", 8080);\n`);
    expect(r.unsupported).toEqual([]);
    expect(r.warnings).toEqual([expect.objectContaining({ kind: "usage", name: "connectFirestoreEmulator", line: 2 })]);
  });

  test("firebase-admin namespace goes through the switch; admin.messaging() is a warning", () => {
    const r = run(`import * as admin from "firebase-admin";\nadmin.initializeApp();\nadmin.firestore();\n`);
    expect(r.code).toContain(`from "@cinderdb/switch"`);
    const r2 = run(`import admin from "firebase-admin";\nadmin.messaging().send(m);\n`);
    expect(r2.code).toContain(`import admin from "@cinderdb/switch"`);
    expect(r2.warnings).toEqual([]); // default imports are not member-checked; namespace imports are
    const r3 = run(`import * as admin from "firebase-admin";\nadmin.messaging().send(m);\n`, {
      exports: new Map([...EXPORTS, ["@cinderdb/switch", ex("default", "messaging", "firestore")]]),
    });
    expect(r3.warnings.map((w) => w.name)).toEqual(["messaging"]);
  });

  test("direct admin mode moves switch imports on to the Cinder packages", () => {
    const exportsDirect = new Map([...EXPORTS, ["@cinderdb/admin", ex("getFirestore", "FieldValue")], ["@cinderdb/auth/admin", ex("getAuth")], ["firebase-admin/app", ex("initializeApp", "getApps")]]);
    const r = transformSource(
      `import { getApps } from "@cinderdb/switch/app";\nimport { getFirestore } from "@cinderdb/switch/firestore";\nimport { getAuth } from "firebase-admin/auth";\n`,
      "a.ts",
      { table: moduleTable("direct"), exports: exportsDirect }
    );
    expect(r.code).toBe(`import { getApps } from "firebase-admin/app";\nimport { getFirestore } from "@cinderdb/admin";\nimport { getAuth } from "@cinderdb/auth/admin";\n`);
  });
});

describe("initializeApp cinder block", () => {
  const urls = { firestoreUrl: "wss://db.example.com/docstore/ws", authUrl: "https://auth.example.com" };

  test("identifier argument is spread", () => {
    const r = run(`import { initializeApp } from "firebase/app";\nconst app = initializeApp(firebaseConfig);\n`, { urls });
    expect(r.code).toBe(
      `import { initializeApp } from "@cinderdb/web/app";\nconst app = initializeApp({ ...firebaseConfig, cinder: { firestoreUrl: "wss://db.example.com/docstore/ws", authUrl: "https://auth.example.com" } });\n`
    );
    expect(r.initializeAppCalls).toBe(1);
  });

  test("multi-line object literal with trailing comma, keeping the indentation", () => {
    const code = `import { initializeApp as init } from "firebase/app";\ninit({\n  apiKey: "k",\n  projectId: "p",\n}, "second");\n`;
    const r = run(code, { envPrefix: "NEXT_PUBLIC_" });
    expect(r.code).toBe(
      `import { initializeApp as init } from "@cinderdb/web/app";\ninit({\n  apiKey: "k",\n  projectId: "p",\n  cinder: { firestoreUrl: process.env.NEXT_PUBLIC_CINDER_FIRESTORE_URL, authUrl: process.env.NEXT_PUBLIC_CINDER_AUTH_URL, storageUrl: process.env.NEXT_PUBLIC_CINDER_STORAGE_URL },\n}, "second");\n`
    );
  });

  test("single-line, empty and missing options", () => {
    const r = run(`import { initializeApp } from "firebase/app";\ninitializeApp({ projectId: "p" });\ninitializeApp({});\ninitializeApp();\n`, { urls: { firestoreUrl: "ws://x" } });
    expect(r.code).toBe(
      `import { initializeApp } from "@cinderdb/web/app";\ninitializeApp({ projectId: "p", cinder: { firestoreUrl: "ws://x" } });\ninitializeApp({ cinder: { firestoreUrl: "ws://x" } });\ninitializeApp({ cinder: { firestoreUrl: "ws://x" } });\n`
    );
  });

  test("running twice changes nothing more, and an existing cinder block is kept", () => {
    const first = run(`import { initializeApp } from "firebase/app";\ninitializeApp(cfg);\n`, { urls });
    const second = run(first.code, { urls });
    expect(second.changed).toBe(false);
    expect(second.initializeAppCalls).toBe(0);
  });

  test("admin initializeApp is never touched", () => {
    const r = run(`import { initializeApp } from "firebase-admin/app";\ninitializeApp({ projectId: "p" });\n`, { urls });
    expect(r.code).toBe(`import { initializeApp } from "@cinderdb/switch/app";\ninitializeApp({ projectId: "p" });\n`);
  });

  test("initializeApp: false leaves calls alone", () => {
    const r = run(`import { initializeApp } from "firebase/app";\ninitializeApp(cfg);\n`, { urls, initializeApp: false });
    expect(r.code).toBe(`import { initializeApp } from "@cinderdb/web/app";\ninitializeApp(cfg);\n`);
  });
});

describe("files", () => {
  test("TSX and JS parse", () => {
    const tsx = run(`import { getAuth } from "firebase/auth";\nexport const A = () => <div>{String(getAuth())}</div>;\n`, {}, "a.tsx");
    expect(tsx.code).toContain("@cinderdb/auth/web");
    const js = run(`const { getStorage } = require("firebase/storage");\n`, {}, "a.cjs");
    expect(js.code).toContain("@cinderdb/storage/web");
  });
});
