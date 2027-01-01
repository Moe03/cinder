// Type tests: compiles, with tsc,
//   - test/types/firestore-types-sample.ts: code written against @firebase/firestore-types (the published v8
//     Firestore types) fed with @cinderdb/compat objects;
//   - test/types/v8-namespace-sample.ts: v8 code naming types through the namespace (firebase.firestore.Query,
//     firebase.User, firebase.storage.Reference, ...);
//   - the v8 quickstart, which type-checks against the real firebase/compat types, with only its imports switched
//     to @cinderdb/compat.
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const here = import.meta.dir;

test("v8 samples and the quickstart compile against the compat types", () => {
  const src = readFileSync(join(here, "quickstart/quickstart.ts"), "utf8").replaceAll('"firebase/compat/', '"@cinderdb/compat/');
  mkdirSync(join(here, ".generated"), { recursive: true });
  writeFileSync(join(here, ".generated/quickstart.cinder.ts"), src);
  const tsc = join(here, "../node_modules/typescript/bin/tsc");
  const r = Bun.spawnSync(["bun", tsc, "-p", join(here, "types/tsconfig.json"), "--noEmit"], { cwd: join(here, ".."), stdout: "pipe", stderr: "pipe" });
  const out = r.stdout.toString() + r.stderr.toString();
  expect(out).toBe("");
  expect(r.exitCode).toBe(0);
}, 60000);
