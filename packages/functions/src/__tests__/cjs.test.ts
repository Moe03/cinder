// CommonJS functions folders (firebase init's JavaScript template, tsc output) load through the shim with their
// exports and relative requires intact.
import { describe, expect, test } from "bun:test";
import path from "node:path";
import { collectFunctions } from "../definitions";
import { loadFunctionsModule } from "../load";
import { isCommonJs, wrapCommonJs } from "../shim";

describe("CommonJS functions folders", () => {
  test("exports, require of a sibling file and `this` survive", async () => {
    const { module } = await loadFunctionsModule(path.join(import.meta.dir, "fixtures", "cjs"));
    const names = collectFunctions(module).map((f) => `${f.name}:${f.def.__docstoreTrigger}`).sort();
    expect(names).toEqual(["add:callable", "hello:https", "legacy:callable"]);
    expect((module as any).default.thisIsExports).toBe(true);
    expect(await (module as any).default.add.run({ data: { a: 2, b: 3 } })).toBe(5);
  });

  test("which files are CommonJS", () => {
    const f = path.join(import.meta.dir, "fixtures", "cjs", "index.js");
    expect(isCommonJs(f, "js", "exports.a = 1;")).toBe(true);
    expect(isCommonJs(f, "cjs", "import x from 'y'")).toBe(true);
    expect(isCommonJs(f, "js", "import { a } from './a';\nexport const b = a;")).toBe(false);
    expect(isCommonJs(f, "js", "const m = await import('./a');\nexports.b = 1;")).toBe(true);
    expect(isCommonJs(f, "mjs", "exports.a = 1;")).toBe(false);
    expect(isCommonJs(f, "ts", "exports.a = 1;")).toBe(false);
    expect(wrapCommonJs("#!/usr/bin/env node\nexports.a = 1;")).not.toContain("#!");
  });
});
