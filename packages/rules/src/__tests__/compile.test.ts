// Parse and compile errors (the emulator rejects the same files: see corpus/compile.ts) and `cinder-rules check`.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { compileRules } from "../ruleset";
import { RulesSyntaxError, parseRules } from "../parser";
import { RulesCompileError } from "../static";
import { checkRules } from "../check";

const wrap = (body: string) => `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
${body}
  }
}`;

function compileError(body: string): RulesSyntaxError {
  try {
    compileRules(wrap(body));
  } catch (e) {
    if (e instanceof RulesSyntaxError) return e;
    throw e;
  }
  throw new Error("compiled");
}

describe("parser", () => {
  test("structure: version, nested matches, wildcards, functions with let", () => {
    const f = parseRules(wrap(`function f(a) { let b = a + 1; return b; }
    match /a/{x}/{rest=**} { allow read, write: if f(1) == 2; match /c/{d} { allow get; } }`));
    expect(f.version).toBe("2");
    const root = f.services[0].body[0] as any;
    expect(root.path.map((s: any) => s.kind)).toEqual(["lit", "var", "lit"]);
    const m = root.body[1];
    expect(m.path).toEqual([{ kind: "lit", value: "a" }, { kind: "var", name: "x" }, { kind: "rest", name: "rest" }]);
    expect(m.body[0].methods).toEqual(["read", "write"]);
    expect(root.body[0].lets[0].name).toBe("b");
  });

  test("no rules_version line means version 1", () => {
    expect(parseRules("service cloud.firestore { match /databases/{d}/documents { match /a/{b} { allow read; } } }").version).toBe("1");
  });

  test("syntax errors carry line and column", () => {
    const e = compileError("    match /a/{b} {\n      allow read: if (1 + ;\n    }");
    expect(e.line).toBe(5);
    expect(e.col).toBeGreaterThan(0);
    expect(e).not.toBeInstanceOf(RulesCompileError);
  });

  test("Firebase lexing quirks", () => {
    expect(() => compileRules(wrap("match /a/{b} { allow read: if 010 == 10; }"))).toThrow(RulesSyntaxError);
    expect(() => compileRules(wrap("match /a/{b} { allow read: if 1.size() == 1; }"))).toThrow(RulesSyntaxError);
    expect(() => compileRules(wrap("match /a/{b} { allow read: if --1 == 1; }"))).toThrow(RulesSyntaxError);
    expect(() => compileRules(wrap("match /a/{b} { allow read: if 5. < 6 && .5 < 1; }"))).not.toThrow();
    expect(() => compileRules(wrap("match /a/{if} { allow read; }"))).toThrow(RulesSyntaxError);
  });
});

describe("compile errors Firebase reports", () => {
  const cases: [string, string][] = [
    ["function f() { return true; } function f() { return false; } match /a/{b} { allow read: if f(); }", "already defined"],
    ["function f(x) { return x == 0 || f(x - 1); } match /a/{b} { allow read: if f(1); }", "Recursive call"],
    ["function f() { return g(); } function g() { return f(); } match /a/{b} { allow read; }", "call cycle between [f,g]"],
    ["function f() { let a = 1; let a = 2; return a; } match /a/{b} { allow read: if f() == 2; }", "already bound"],
    ["match /a/{b} { allow read: if b.matches('('); }", "Invalid regular expression"],
    ["match /a/{b} { allow read: if b.matches('a{1001}'); }", "Invalid regular expression"],
    ["match /a/{b} { allow read: if 9223372036854775808 > 0; }", "Invalid number literal"],
    ["match /a/{b} { }", "at least one declaration"],
    ["match /{a=**}/{b=**} { allow read; }", "Only one glob"],
  ];
  for (const [body, msg] of cases) {
    test(msg, () => {
      const e = compileError(body);
      expect(e).toBeInstanceOf(RulesCompileError);
      expect(e.message).toContain(msg);
    });
  }
  test("not errors: unknown names, arity, shadowing in a nested scope", () => {
    expect(() => compileRules(wrap("function f(x) { return true; } match /a/{b} { function f() { return nope; } allow read: if f() && g(1, 2); }"))).not.toThrow();
  });
});

describe("cinder-rules check", () => {
  const storage = `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /u/{uid}/{file} {
      allow create: if request.resource.metadata.owner == request.auth.uid && request.resource.md5Hash != null;
      allow read: if exists(/databases/x) && math.cube(1) == 1 && file.frob() && undefinedName;
      allow push: if true;
    }
  }
}`;

  test("reports what Cinder cannot run, with positions", () => {
    const r = checkRules(storage);
    expect(r.ok).toBe(false);
    expect(r.service).toBe("storage");
    const lines = r.problems.map((p) => `${p.line} ${p.severity} ${p.message.split(" ").slice(0, 3).join(" ")}`);
    expect(lines).toEqual([
      "5 error request.resource.md5Hash is not",
      "6 error exists() is not",
      "6 error unknown function 'math.cube'",
      "6 error unknown method 'frob()'",
      "6 warning 'undefinedName' is not",
      "7 warning unknown method 'push'",
    ]);
  });

  test("a clean firestore file is ok", () => {
    const r = checkRules(wrap("function own() { return request.auth.uid == resource.data.owner; } match /a/{b} { allow read: if own() && b.size() > 0 && get(/databases/$(database)/documents/x/$(b)).data.n == 1; }"));
    expect(r).toMatchObject({ ok: true, service: "firestore", version: "2", problems: [] });
  });

  test("syntax errors", () => {
    const r = checkRules("rules_version = '2';\nservice cloud.firestore { match /a/{b} { allow read: if ; } }");
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toMatchObject({ severity: "error", line: 2 });
  });

  test("the CLI exits non-zero and prints file:line:col", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cinder-rules-"));
    const bad = join(dir, "storage.rules");
    const good = join(dir, "firestore.rules");
    writeFileSync(bad, storage);
    writeFileSync(good, wrap("match /a/{b} { allow read: if true; }"));
    const cli = join(import.meta.dir, "..", "cli.ts");
    const run = (...args: string[]) => {
      const p = Bun.spawnSync(["bun", cli, ...args]);
      return { code: p.exitCode, out: p.stdout.toString() };
    };
    const r1 = run("check", bad);
    expect(r1.code).toBe(1);
    expect(r1.out).toContain(`${bad}:5:`);
    const r2 = run("check", good);
    expect(r2.code).toBe(0);
    expect(r2.out).toContain("ok (firestore, rules_version 2)");
    expect(run("check").code).toBe(2);
    expect(JSON.parse(run("check", good, "--json").out)[0].ok).toBe(true);
  });
});
