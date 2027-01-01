// functions.config() and firebase-functions/params at runtime: the runtime config from CLOUD_RUNTIME_CONFIG (JSON or
// a file path) or .runtimeconfig.json, and params from the environment with defaults and typed parsing.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetConfig, config } from "../v1/config";
import { info } from "../logger";
import { defineBoolean, defineInt, defineList, defineSecret, defineString, expr } from "../params";

const saved = { ...process.env };
const cwd = process.cwd();
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  process.chdir(cwd);
  _resetConfig();
});

describe("functions.config()", () => {
  test("reads CLOUD_RUNTIME_CONFIG as JSON", () => {
    process.env.CLOUD_RUNTIME_CONFIG = JSON.stringify({ mail: { from: "noreply@example.test" } });
    expect(config().mail.from).toBe("noreply@example.test");
  });

  test("reads CLOUD_RUNTIME_CONFIG as a file path, else .runtimeconfig.json in the working directory, else {}", () => {
    const dir = mkdtempSync(join(tmpdir(), "cinder-fn-config-"));
    try {
      writeFileSync(join(dir, "cfg.json"), JSON.stringify({ a: { b: "file" } }));
      process.env.CLOUD_RUNTIME_CONFIG = join(dir, "cfg.json");
      expect(config()).toEqual({ a: { b: "file" } });
      _resetConfig();
      delete process.env.CLOUD_RUNTIME_CONFIG;
      writeFileSync(join(dir, ".runtimeconfig.json"), JSON.stringify({ a: { b: "dotfile" } }));
      process.chdir(dir);
      expect(config()).toEqual({ a: { b: "dotfile" } });
      _resetConfig();
      rmSync(join(dir, ".runtimeconfig.json"));
      expect(config()).toEqual({});
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("params", () => {
  test("values come from the environment, with defaults and typed parsing", () => {
    process.env.GREETING = "hi";
    process.env.RETRIES = "3";
    process.env.FEATURE_ON = "true";
    process.env.REGIONS = "eu,us";
    process.env.API_KEY = "test-not-a-secret";
    expect(defineString("GREETING").value()).toBe("hi");
    expect(defineString("MISSING_WITH_DEFAULT", { default: "fallback" }).value()).toBe("fallback");
    expect(defineInt("RETRIES").value()).toBe(3);
    expect(defineBoolean("FEATURE_ON").value()).toBe(true);
    expect(defineList("REGIONS").value()).toEqual(["eu", "us"]);
    expect(defineSecret("API_KEY").value()).toBe("test-not-a-secret");
    expect(String(defineString("GREETING"))).toBe("params.GREETING");
  });

  test("a missing param without a default, or a bad integer, throws", () => {
    expect(() => defineString("NOT_SET_ANYWHERE").value()).toThrow("parameter NOT_SET_ANYWHERE is not set");
    process.env.RETRIES = "three";
    expect(() => defineInt("RETRIES").value()).toThrow("not an integer");
  });

  test("lists as the Firebase CLI writes them, comparisons, thenElse and expr", () => {
    process.env.REGIONS = '["eu","a,b"]';
    process.env.ENVIRONMENT = "prod";
    process.env.IS_PROD = "false";
    expect(defineList("REGIONS").value()).toEqual(["eu", "a,b"]);
    expect(defineList("REGIONS").equals(["a,b", "eu"]).value()).toBe(true);
    const env = defineString("ENVIRONMENT");
    expect(env.equals("prod").thenElse(5, 0).value()).toBe(5);
    expect(env.notEquals("prod").value()).toBe(false);
    expect(defineBoolean("IS_PROD").thenElse("big", "small").value()).toBe("small");
    expect(defineInt("UNSET_COUNT", { default: 3 }).greaterThan(2).value()).toBe(true);
    expect(expr`gs://${env}-files/${1}`.value()).toBe("gs://prod-files/1");
    expect(String(env.equals("prod").thenElse(5, 0))).toBe('params.ENVIRONMENT == "prod" ? 5 : 0');
  });
});

describe("logger", () => {
  const lines: any[] = [];
  const write = process.stdout.write;
  const logged = (...args: unknown[]) => {
    process.stdout.write = ((l: string) => (lines.push(JSON.parse(l)), true)) as any;
    try {
      info(...args);
    } finally {
      process.stdout.write = write;
    }
    return lines.pop();
  };

  test("one object is the entry's fields, its message kept; text wins over a message field", () => {
    expect(logged({ message: "hi", additional: "field" })).toEqual({ severity: "INFO", message: "hi", additional: "field" });
    expect(logged("text", { message: "hi", a: 1 })).toEqual({ severity: "INFO", message: "text", a: 1 });
    expect(logged("plain %s", "x")).toEqual({ severity: "INFO", message: "plain x" });
  });

  test("the same object twice is written twice; only a cycle is [Circular]", () => {
    const o = { a: "b" };
    const cycle: any = { o };
    cycle.self = cycle;
    expect(logged("m", { one: o, list: [o, o], cycle })).toEqual({ severity: "INFO", message: "m", one: o, list: [o, o], cycle: { o, self: "[Circular]" } });
  });
});
