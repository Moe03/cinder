// A typical team's Storage rules tests through the published @firebase/rules-unit-testing, run unchanged against
// Google's Storage emulator and against Cinder (the emulator run is the reference).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";

let env: RulesTestEnvironment;
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: "demo-foo",
    storage: { rules: readFileSync(join(__dirname, "..", "storage.rules"), "utf8") },
  });
});
afterAll(async () => {
  await env?.cleanup();
});
beforeEach(async () => {
  await env.clearStorage();
});

const st = (uid?: string, claims: Record<string, unknown> = {}) => (uid ? env.authenticatedContext(uid, claims) : env.unauthenticatedContext()).storage();
const seed = (path: string, meta: Record<string, unknown> = { contentType: "image/png" }) =>
  env.withSecurityRulesDisabled(async (c) => void (await c.storage().ref(path).put(PNG, meta)));

describe("user folders", () => {
  test("the owner uploads a small image", async () => {
    await assertSucceeds(st("alice").ref("users/alice/a.png").put(PNG, { contentType: "image/png" }));
  });
  test("a non-image content type is refused", async () => {
    await assertFails(st("alice").ref("users/alice/a.txt").put(PNG, { contentType: "text/plain" }));
  });
  test("a file of 1 MiB or more is refused", async () => {
    await assertFails(st("alice").ref("users/alice/big.png").put(new Uint8Array(1024 * 1024), { contentType: "image/png" }));
  });
  test("someone else's folder is refused, signed in or not", async () => {
    await assertFails(st("bob").ref("users/alice/a.png").put(PNG, { contentType: "image/png" }));
    await assertFails(st().ref("users/alice/a.png").put(PNG, { contentType: "image/png" }));
  });
  test("only the owner reads and deletes", async () => {
    await seed("users/alice/a.png");
    await assertSucceeds(st("alice").ref("users/alice/a.png").getMetadata());
    await assertFails(st("bob").ref("users/alice/a.png").getMetadata());
    await assertFails(st("bob").ref("users/alice/a.png").delete());
    await assertSucceeds(st("alice").ref("users/alice/a.png").delete());
  });
});

describe("public files and lists", () => {
  test("anyone reads a public file", async () => {
    await seed("public/logo.png");
    await assertSucceeds(st().ref("public/logo.png").getMetadata());
  });
  test("listing needs a signed-in user", async () => {
    await seed("public/logo.png");
    await assertSucceeds(st("alice").ref("public").listAll());
    await assertFails(st().ref("public").listAll());
  });
  test("only admins (custom claim) write public files", async () => {
    await assertSucceeds(st("root", { admin: true }).ref("public/new.png").put(PNG, { contentType: "image/png" }));
    await assertFails(st("alice").ref("public/new.png").put(PNG, { contentType: "image/png" }));
  });
});

describe("custom metadata", () => {
  test("writes need request.resource.metadata.owner to be the caller", async () => {
    await assertSucceeds(st("alice").ref("tagged/a.png").put(PNG, { contentType: "image/png", customMetadata: { owner: "alice" } }));
    await assertFails(st("alice").ref("tagged/b.png").put(PNG, { contentType: "image/png", customMetadata: { owner: "bob" } }));
  });
  test("reads follow the stored resource.metadata", async () => {
    await seed("tagged/pub.png", { contentType: "image/png", customMetadata: { visibility: "public" } });
    await seed("tagged/priv.png", { contentType: "image/png", customMetadata: { visibility: "private" } });
    await assertSucceeds(st().ref("tagged/pub.png").getMetadata());
    await assertFails(st().ref("tagged/priv.png").getMetadata());
  });
});

describe("the test environment itself", () => {
  test("withSecurityRulesDisabled uploads anywhere and clearStorage removes it", async () => {
    await seed("anywhere/x.bin", { contentType: "application/octet-stream" });
    let names: string[] = [];
    await env.withSecurityRulesDisabled(async (c) => {
      names = (await c.storage().ref("anywhere").listAll()).items.map((i) => i.name);
    });
    expect(names).toEqual(["x.bin"]);
  });
});
