// The emulator rules endpoints (cinder emulators:start): what @firebase/rules-unit-testing calls to load rules, with
// the Firestore and Storage emulators' request and response shapes.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRulesEmulator, RulesLoadError } from "../emulator";

const OPEN = "rules_version = '2';\nservice cloud.firestore { match /databases/{db}/documents { match /{d=**} { allow read, write: if true; } } }";
const CLOSED = "rules_version = '2';\nservice cloud.firestore { match /databases/{db}/documents { match /{d=**} { allow read, write: if false; } } }";
const STORAGE = "rules_version = '2';\nservice firebase.storage { match /b/{bucket}/o { match /{f=**} { allow read: if true; } } }";

const emu = createRulesEmulator({
  projectId: "demo-a",
  data: { getDoc: async () => null },
  storage: { auth: () => null, getMetadata: async () => null },
  log: () => {},
});
let server: Server;
let base = "";
beforeAll(async () => {
  server = createServer((req, res) => void emu.handle(req, res).then((done) => done || res.writeHead(404).end()));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections?.();
  server.close();
});
const put = (path: string, body: unknown) => fetch(base + path, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const ctx = { uid: "u", claims: {} };

describe("Firestore rules endpoint", () => {
  test("no rules: everything is allowed, as in the Firestore emulator", async () => {
    expect(await emu.policy.check(ctx as any, "read", "a/b")).toBe(true);
  });

  test("PUT :securityRules loads them for the served project; GET returns the source", async () => {
    const r = await put("/emulator/v1/projects/demo-a:securityRules", { rules: { files: [{ content: CLOSED }] } });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ rulesSource: { files: [{ content: CLOSED }] } });
    expect(await emu.policy.check(ctx as any, "read", "a/b")).toBe(false);
    const g = await fetch(base + "/emulator/v1/projects/demo-a:securityRules");
    expect((await g.json()).rulesSource.files[0].content).toBe(CLOSED);
  });

  test("a compile error is INVALID_ARGUMENT and keeps the old rules", async () => {
    const r = await put("/emulator/v1/projects/demo-a:securityRules", { rules: { files: [{ content: "service cloud.firestore {" }] } });
    expect(r.status).toBe(400);
    const j = await r.json();
    expect(j.error.status).toBe("INVALID_ARGUMENT");
    expect(j.error.message).toStartWith("Error compiling rules:");
    expect(emu.firestoreRules("demo-a")).toBe(CLOSED);
  });

  test("rules of another project are stored but do not judge this one", async () => {
    expect((await put("/emulator/v1/projects/demo-b:securityRules", { rules: { files: [{ content: OPEN }] } })).status).toBe(200);
    expect(emu.firestoreRules("demo-b")).toBe(OPEN);
    expect(await emu.policy.check(ctx as any, "read", "a/b")).toBe(false);
    expect(() => emu.setFirestoreRules("demo-a", "nope")).toThrow(RulesLoadError);
  });
});

describe("Storage rules endpoint", () => {
  test("the Storage emulator's validation messages", async () => {
    const bad = async (body: unknown) => {
      const r = await put("/internal/setRules", body);
      expect(r.status).toBe(400);
      return r.text();
    };
    expect(await bad({})).toContain("Request body must include 'rules.files' array");
    expect(await bad({ rules: { files: [{ name: "x" }] } })).toContain("Each member of 'rules.files' array must contain 'name' and 'content'");
    expect(await bad({ rules: { files: [{ name: "a", content: STORAGE }, { name: "b", content: STORAGE }] } })).toContain("must contain 'name', 'content', and 'resource'");
    expect(await bad({ rules: { files: [{ name: "x", content: "service firebase.storage {" }] } })).toContain("There was an error updating rules, see logs for more details");
  });

  test("valid rules load", async () => {
    const r = await put("/internal/setRules", { rules: { files: [{ name: "storage.rules", content: STORAGE }] } });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ message: "Rules updated successfully" });
  });
});
