// The Firebase v8 quickstart port (quickstart/quickstart.ts) runs unchanged except for its imports:
//   - against a local cinder stack through @cinderdb/compat (needs a local Postgres), and
//   - against the Firebase emulators through the real firebase/compat SDK (`bun run test` starts them on free ports;
//     run alone: Firestore 18280, Auth 19299, Storage 19298, started with `bun test/emulator/emulators.ts start`),
// and both runs must observe exactly the same things. Run alone, each side is skipped when its backend is not
// running; under `bun run test` (CINDER_TEST_REQUIRE_SERVICES=1) a missing backend fails the run.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emulatorsUp, EMULATORS } from "./emulator/emulators";
import { diffLogs, normalize, readGolden, updateGolden, writeGolden } from "./parity";
import { PROJECT_ID, stackAvailable, startStack, type Stack } from "./stack";

const here = import.meta.dir;
const source = readFileSync(join(here, "quickstart/quickstart.ts"), "utf8");

/** The cinder variant: the same file with only the firebase/compat imports rewritten. */
function cinderSource(): string {
  let n = 0;
  const out = source.replace(/from "firebase\/compat\/(app)"|import "firebase\/compat\/(auth|firestore|storage)"/g, (m) => {
    n++;
    return m.replace("firebase/compat/", "@cinderdb/compat/");
  });
  if (n !== 4) throw new Error(`expected 4 firebase/compat imports in the quickstart, found ${n}`);
  return out;
}

const pgUp = await stackAvailable();
const emuUp = await emulatorsUp();
const run = `qs${Date.now().toString(36)}`;
const logs: { cinder?: unknown[]; firebase?: unknown[] } = {};
const golden = (readGolden("quickstart")?.log as unknown[] | undefined) ?? null;

/**
 * Steps where cinder is known to differ from Firebase, with the reason and the package that owns the fix.
 * The comparison still requires every other step to match exactly.
 */
const KNOWN_DIFFERENCES: Record<string, string> = {
  // None at present: auth.badEmail (WP3) and st.observer (WP4) were fixed upstream.
};

describe("v8 quickstart", () => {
  let stack: Stack | undefined;
  beforeAll(async () => {
    if (pgUp) stack = await startStack();
  }, 30000);
  afterAll(async () => {
    await stack?.close();
  });

  test("the cinder variant differs from the original only in its four import lines", () => {
    const a = source.split("\n");
    const b = cinderSource().split("\n");
    expect(b.length).toBe(a.length);
    const changed = a.flatMap((line, i) => (line === b[i] ? [] : [`${line} -> ${b[i]}`]));
    expect(changed).toEqual([
      'import firebase from "firebase/compat/app"; -> import firebase from "@cinderdb/compat/app";',
      'import "firebase/compat/auth"; -> import "@cinderdb/compat/auth";',
      'import "firebase/compat/firestore"; -> import "@cinderdb/compat/firestore";',
      'import "firebase/compat/storage"; -> import "@cinderdb/compat/storage";',
    ]);
  });

  (pgUp ? test : test.skip)(
    "runs on cinder through @cinderdb/compat",
    async () => {
      const dir = join(here, ".generated");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "quickstart.cinder.ts");
      writeFileSync(file, cinderSource());
      const { runQuickstart } = await import(file);
      const log = await runQuickstart({ config: stack!.config, appName: `${run}-app`, run: `${run}c`, emulators: stack!.emulators });
      logs.cinder = normalize(log, run) as unknown[];
      const byKey = Object.fromEntries(log.map((e: unknown[]) => [e[0], e.slice(1)]));
      // A few anchors, so this test means something even without the emulators.
      expect(byKey["auth.created"]).toEqual([`${run}c@example.com`, false, true, "signIn"]);
      expect(byKey["fe.rated"]).toEqual([2, 4.5]);
      expect(byKey["fe.ranking"]![0]).toEqual(["Golden Wok", "Slice Club", "Bella Napoli", "Le Petit Bistro", "Sushi Zen", "Taco Loco"]);
      expect(byKey["st.put"]).toEqual(["success", 12, 12, true, "image/png", 12]);
      expect(byKey["app.deleted"]).toEqual(["app-compat/no-app"]);
    },
    60000
  );

  (emuUp ? test : test.skip)(
    "runs on the Firebase emulators through firebase/compat",
    async () => {
      const { runQuickstart } = await import("./quickstart/quickstart");
      const log = await runQuickstart({
        config: { apiKey: "synthetic-api-key", projectId: PROJECT_ID, storageBucket: `${PROJECT_ID}.appspot.com`, appId: "1:000000000000:web:000000000000" },
        appName: `${run}-app`,
        run: `${run}c`,
        emulators: EMULATORS,
      });
      logs.firebase = normalize(log, run) as unknown[];
      if (updateGolden) writeGolden("quickstart", { log: logs.firebase });
      else if (golden) expect(logs.firebase).toEqual(golden);
    },
    60000
  );

  // Against the live emulator run when there is one, else against the recorded one (test/golden/quickstart.json).
  (pgUp && (emuUp || golden) ? test : test.skip)("cinder observes the same thing as Firebase, step by step", () => {
    const reference = logs.firebase ?? golden;
    expect(logs.cinder!.length).toBeGreaterThan(40);
    expect(diffLogs(logs.cinder, reference, KNOWN_DIFFERENCES)).toEqual([]);
  });
});
