// The suites: where each one lives, the Cinder stack it needs and how it is started (its own runner and flags).
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { both, cleanEnv, CONF, devStack, freshDatabase, parseJunit, REPO, spawnCinder, FRONT, frontEnv, googleFront, guarded, HERE, LOGS, parseGo, parseMocha, parseVitest, PORTS, PROJECT, throwawayServiceAccount, WORK, type Case, type Stack } from "./lib";

export interface Suite {
  name: string;
  repo: string;
  tag: string;
  /** How the suite is pointed at Cinder. */
  mode: string;
  start?(): Promise<Stack>;
  run(grep?: string): Promise<Case[]>;
  skipReason?(c: Case): string | undefined;
}

const JS = { repo: "firebase/firebase-js-sdk", tag: "firebase@13.5.1" };
const JS_DIR = join(WORK, "firebase-js-sdk");
const at = (p: keyof typeof PORTS) => `127.0.0.1:${PORTS[p]}`;
const EMULATOR = "the suite's own emulator mode, on `cinder emulators:start`";
const MIN = 60_000;

const PUBLIC_STORAGE_RULES = `rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /public/{allPaths=**} { allow read, write: if request.auth != null; }
  }
}
`;

/** config/project.json: the file the SDK's CI writes from a secret; demo values. */
function projectJson(project = PROJECT) {
  writeFileSync(join(JS_DIR, "config", "project.json"), JSON.stringify({ apiKey: "fake-api-key", authDomain: `${project}.firebaseapp.com`, projectId: project, storageBucket: `${project}.appspot.com`, databaseURL: `http://localhost:${PORTS.database}/?ns=${project}` }, null, 2));
}

async function vitest(o: { suite: string; pkg: string; project: "node" | "browser"; files: string[]; env?: Record<string, string>; browserDefaults?: unknown; pageEnv?: Record<string, string>; front?: boolean; grep?: string; args?: string[]; timeoutMs?: number; config?: string }): Promise<Case[]> {
  const pkg = join(JS_DIR, o.pkg);
  const out = join(LOGS, `${o.suite}.json`);
  rmSync(out, { force: true });
  const wrap = o.project === "browser" && !!(o.browserDefaults || o.pageEnv || o.front);
  const cmd = ["node", join(JS_DIR, "node_modules", "vitest", "vitest.mjs"), "run", ...(wrap ? ["--config", join(HERE, "shims", "vitest.wrap.mjs"), "--root", pkg] : []), `--project=${o.project}`, ...o.files, "--reporter=default", "--reporter=json", `--outputFile.json=${out}`, ...(o.args ?? []), ...(o.grep ? ["-t", o.grep] : [])];
  const r = await guarded(cmd, {
    cwd: pkg,
    env: cleanEnv({ VITEST_MAX_FORKS: "2", ...(wrap ? { CINDER_SUITE_CONFIG: join(pkg, "vitest.config.mjs"), CINDER_BROWSER_DEFAULTS: JSON.stringify(o.browserDefaults), CINDER_BROWSER_ENV: JSON.stringify(o.pageEnv ?? {}), ...(o.front ? { CINDER_FRONT_PORT: String(FRONT.tls) } : {}) } : {}), ...(o.front && o.project === "node" ? frontEnv("node") : {}), ...o.env }),
    timeoutMs: o.timeoutMs ?? 15 * MIN,
    log: o.suite,
  });
  if (!existsSync(out)) return [{ name: "(run)", status: "failed", message: r.timedOut ? "timed out, no report" : `vitest wrote no report (exit ${r.code}), see ${o.suite}.log` }];
  return parseVitest(out, pkg);
}

const firestoreEnv = { FIRESTORE_TARGET_BACKEND: "emulator", FIRESTORE_EMULATOR_PORT: String(PORTS.firestore), FIRESTORE_EMULATOR_PROJECT_ID: "test-emulator" };
const storageDefaults = { emulatorHosts: { storage: at("storage"), auth: at("auth") } };
const FUNCTIONS_ENV = { FIREBASE_FUNCTIONS_EMULATOR_HOST: "127.0.0.1", FIREBASE_FUNCTIONS_EMULATOR_PORT: String(PORTS.functions) };
const FRONTED = "the suite's own production mode; google-front.mjs answers for Google's API hosts and forwards to `cinder emulators:start`";
const AUTH_PROJECT = "demo-emulatedproject";

const js: Suite[] = [
  ...(["node", "browser"] as const).map((project): Suite => ({
    name: `firestore-compat-${project}`,
    ...JS,
    mode: EMULATOR,
    start: () => (projectJson("test-emulator"), devStack({ project: "test-emulator", services: ["firestore"], name: `firestore-compat-${project}` })),
    run: (grep) => vitest({ suite: `firestore-compat-${project}`, pkg: "packages/firestore-compat", project, files: ["test"], env: firestoreEnv, grep }),
  })),
  {
    name: "firestore-lite-browser",
    ...JS,
    mode: EMULATOR,
    start: () => (projectJson("test-emulator"), devStack({ project: "test-emulator", services: ["firestore"], name: "firestore-lite-browser" })),
    run: (grep) => vitest({ suite: "firestore-lite-browser", pkg: "packages/firestore", project: "browser", files: ["test/lite"], env: { ...firestoreEnv, TEST_PLATFORM: "browser_lite" }, grep }),
  },
  // The tests the emulator run of packages/conformance/firestore-web skips (`skipEmulator`, `USE_EMULATOR ? it.skip`,
  // the large-document and comprehensive ones), by running the whole folder against the "production" backend.
  ...(["node", "browser"] as const).map((project): Suite => ({
    name: `firestore-web-production-${project}`,
    ...JS,
    mode: "FIRESTORE_TARGET_BACKEND=prod; google-front.mjs answers for firestore.googleapis.com and forwards to `cinder emulators:start`",
    start: async () => (projectJson(), both(await devStack({ services: ["firestore"], name: `firestore-web-production-${project}` }), await googleFront(`firestore-web-production-${project}`))),
    run: (grep) => vitest({ suite: `firestore-web-production-${project}`, pkg: "packages/firestore", project, files: ["test/integration"], front: true, env: { FIRESTORE_TARGET_BACKEND: "prod", FIRESTORE_PROJECT_ID: PROJECT, FIRESTORE_RUN_COMPREHENSIVE_TESTS: "true", FIRESTORE_RUN_LARGE_DOC_TESTS: "true" }, grep, timeoutMs: 25 * MIN }),
    skipReason: (c) =>
      /[Pp]ipeline|BSON|Large Documents/.test(c.name)
        ? "Enterprise edition only: pipelines, BSON types, 16 MB documents"
        : /IndexedDB|offline writes are sent after restart|persistence|auto detect long polling|with different options/i.test(c.name.replace(/\(Persistence=\w+\)/, ""))
          ? "needs IndexedDB persistence (this project of the suite has none)"
          : "skipped in the suite's source (it.skip)",
  })),
  ...(["node", "browser"] as const).map((project): Suite => ({
    name: `auth-compat-${project}`,
    ...JS,
    mode: EMULATOR,
    start: () => (projectJson(AUTH_PROJECT), devStack({ project: AUTH_PROJECT, services: ["auth"], name: `auth-compat-${project}` })),
    run: (grep) => vitest({ suite: `auth-compat-${project}`, pkg: "packages/auth-compat", project, files: ["test/integration/flows"], env: { FIREBASE_AUTH_EMULATOR_HOST: at("auth"), GCLOUD_PROJECT: AUTH_PROJECT }, grep }),
  })),
  // popup.test.ts and redirect.test.ts are left out: the SDK loads https://apis.google.com/js/api.js for both.
  {
    name: "auth-webdriver",
    ...JS,
    mode: `${EMULATOR}; the SDK in a real page driven by Playwright`,
    start: () => (projectJson(AUTH_PROJECT), devStack({ project: AUTH_PROJECT, services: ["auth"], name: "auth-webdriver" })),
    run: async (grep) => {
      const pkg = join(JS_DIR, "packages", "auth");
      await guarded(["node", join(JS_DIR, "node_modules", "rollup", "dist", "bin", "rollup"), "-c", "test/integration/webdriver/static/rollup.config.js"], { cwd: pkg, env: cleanEnv(), timeoutMs: 3 * MIN, log: "auth-webdriver-rollup" });
      return vitest({ suite: "auth-webdriver", pkg: "packages/auth", project: "node", files: ["test/integration/webdriver/anonymous.test.ts", "test/integration/webdriver/persistence.test.ts"], env: { FIREBASE_AUTH_EMULATOR_HOST: at("auth"), GCLOUD_PROJECT: AUTH_PROJECT }, grep });
    },
  },
  ...(["node", "browser"] as const).map((project): Suite => ({
    name: `functions-compat-${project}`,
    ...JS,
    mode: `${EMULATOR}, with the repo's own config/functions`,
    start: () => (projectJson("functions-integration-test"), devStack({ project: "functions-integration-test", services: ["functions"], functions: join(JS_DIR, "config", "functions"), name: `functions-compat-${project}` })),
    run: (grep) => vitest({ suite: `functions-compat-${project}`, pkg: "packages/functions-compat", project, files: [], env: FUNCTIONS_ENV, pageEnv: FUNCTIONS_ENV, grep }),
  })),
  {
    name: "functions-browser",
    ...JS,
    mode: `${EMULATOR}, with the repo's own config/functions`,
    start: () => (projectJson("functions-integration-test"), devStack({ project: "functions-integration-test", services: ["functions"], functions: join(JS_DIR, "config", "functions"), name: "functions-browser" })),
    // service.test.ts also checks the production URLs, so the emulator origin is given to callable.test.ts only (as in
    // packages/conformance/functions).
    run: async (grep) => [
      ...(await vitest({ suite: "functions-browser", pkg: "packages/functions", project: "browser", files: ["src/callable.test.ts"], pageEnv: { FIREBASE_FUNCTIONS_EMULATOR_ORIGIN: `http://127.0.0.1:${PORTS.functions}` }, grep })),
      ...(await vitest({ suite: "functions-browser-2", pkg: "packages/functions", project: "browser", files: ["src/service.test.ts", "src/error.test.ts", "src/serializer.test.ts"], grep })),
    ],
  },
  {
    name: "storage-browser",
    ...JS,
    mode: `${EMULATOR} (__FIREBASE_DEFAULTS__ set in the page, shims/vitest.wrap.mjs)`,
    start: () => (projectJson(), devStack({ services: ["auth", "storage"], storageRules: PUBLIC_STORAGE_RULES, name: "storage-browser" })),
    run: (grep) => vitest({ suite: "storage-browser", pkg: "packages/storage", project: "browser", files: ["test/integration", "test/browser"], browserDefaults: storageDefaults, grep }),
  },
  // auth-compat ignores __FIREBASE_DEFAULTS__, so storage-compat signs in at identitytoolkit.googleapis.com.
  ...(["node", "browser"] as const).map((project): Suite => ({
    name: `storage-compat-${project}`,
    ...JS,
    mode: FRONTED,
    start: async () => (projectJson(), both(await devStack({ services: ["auth", "storage"], storageRules: PUBLIC_STORAGE_RULES, name: `storage-compat-${project}` }), await googleFront(`storage-compat-${project}`))),
    run: (grep) => vitest({ suite: `storage-compat-${project}`, pkg: "packages/storage-compat", project, files: ["test/integration"], front: true, grep }),
  })),
];

// ------------------------------------------------------------------ Go

const GO_DIR = join(CONF, "go");

/** The official toolchain unpacked in cinder-conformance/go (go.dev, SHA-256 checked), nothing system-wide. */
const goEnv = (extra: Record<string, string>) =>
  cleanEnv({
    GOROOT: join(GO_DIR, "toolchain", "go"),
    GOPATH: join(GO_DIR, "gopath"),
    GOCACHE: join(GO_DIR, "gocache"),
    GOFLAGS: "-mod=mod",
    GOPROXY: "off",
    GOTOOLCHAIN: "local",
    GOTELEMETRY: "off",
    PATH: `${join(GO_DIR, "toolchain", "go", "bin")}:${process.env.PATH}`,
    ...extra,
  });

/** Adds shims/go_front.go.txt to a test package at build time (`-overlay`), leaving the checkout untouched. */
function goOverlay(dir: string, pkg: string): string[] {
  const src = join(LOGS, `go_front_${pkg}_test.go`);
  writeFileSync(src, readFileSync(join(HERE, "shims", "go_front.go.txt"), "utf8").replace("package PACKAGE", `package ${pkg}`));
  const overlay = join(LOGS, `go_overlay_${pkg}.json`);
  writeFileSync(overlay, JSON.stringify({ Replace: { [join(GO_DIR, dir, "zz_cinder_front_test.go")]: src } }));
  return ["-overlay", overlay];
}

async function goTest(o: { suite: string; dir: string; pkgs: string[]; env: Record<string, string>; run?: string; args?: string[]; timeoutMs?: number }): Promise<Case[]> {
  const ms = o.timeoutMs ?? 10 * MIN;
  const r = await guarded(["go", "test", "-json", "-count=1", `-timeout=${Math.round(ms / 1000)}s`, ...(o.args ?? []), ...(o.run ? ["-run", o.run] : []), ...o.pkgs], { cwd: join(GO_DIR, o.dir), env: goEnv(o.env), timeoutMs: ms + MIN, log: o.suite });
  const cases = parseGo(r.log);
  return cases.length ? cases : [{ name: "(run)", status: "failed", message: "no test started before the package ended" }];
}

/** Tests that dial the Cloud Storage gRPC API, which Cinder does not have. */
const GO_GRPC_ONLY = /GRPC|Unfinalized|Appendable|MultiRange|MRD|WriterFlush|SmallFlush/;

/** One process per top-level test, so a client that retries forever costs that test alone (it counts as failed). */
async function goTestEach(o: { suite: string; dir: string; list: string; skip: RegExp; sub: string; env: Record<string, string>; seconds: number }): Promise<Case[]> {
  const cwd = join(GO_DIR, o.dir);
  const listed = await guarded(["go", "test", "-short", "-list", o.list, "."], { cwd, env: goEnv(o.env), timeoutMs: 5 * MIN, log: `${o.suite}-list` });
  const names = readFileSync(listed.log, "utf8").split("\n").filter((n) => /^Test\w+$/.test(n) && !o.skip.test(n));
  const out: Case[] = [];
  for (const name of names) {
    const r = await guarded(["go", "test", "-json", "-count=1", "-short", `-timeout=${o.seconds}s`, "-run", `^${name}$${o.sub}`, "."], { cwd, env: goEnv(o.env), timeoutMs: o.seconds * 1000 + MIN, log: `${o.suite}-${name}` });
    const cases = parseGo(r.log);
    if (/panic: test timed out/.test(readFileSync(r.log, "utf8"))) for (const c of cases) if (c.status === "failed") c.message = `no result within ${o.seconds}s (the Go client retries every 5xx until its context ends)`;
    out.push(...(cases.length ? cases : [{ name, status: "failed" as const, message: `no result, see ${o.suite}-${name}.log` }]));
  }
  return out;
}

const go: Suite[] = [
  {
    name: "go-firestore",
    repo: "googleapis/google-cloud-go",
    tag: "firestore/v1.30.0",
    mode: EMULATOR,
    start: () => devStack({ services: ["firestore"], name: "go-firestore" }),
    run: (grep) =>
      goTest({
        suite: "go-firestore",
        dir: "gcg-firestore/firestore",
        pkgs: ["."],
        env: { FIRESTORE_EMULATOR_HOST: at("firestore"), GCLOUD_TESTS_GOLANG_FIRESTORE_PROJECT_ID: PROJECT, GCLOUD_TESTS_GOLANG_FIRESTORE_KEY: throwawayServiceAccount().file },
        run: grep ?? "Integration",
      }),
  },
  {
    name: "go-storage",
    repo: "googleapis/google-cloud-go",
    tag: "storage/v1.72.0",
    mode: "STORAGE_EMULATOR_HOST, on `cinder emulators:start`",
    start: () => devStack({ services: ["storage"], name: "go-storage" }),
    run: (grep) =>
      goTest({
        suite: "go-storage",
        dir: "gcg-storage/storage",
        pkgs: ["."],
        env: { STORAGE_EMULATOR_HOST: `http://${at("storage")}`, GCLOUD_TESTS_GOLANG_PROJECT_ID: PROJECT, GCLOUD_TESTS_GOLANG_KEY: throwawayServiceAccount().file },
        run: grep ?? "TestIntegration",
        // Its TestMain makes a zonal bucket with storage class RAPID over gRPC and retries for ever, so no test starts.
        timeoutMs: MIN,
      }),
  },
  {
    name: "go-storage-emulated",
    repo: "googleapis/google-cloud-go",
    tag: "storage/v1.72.0",
    mode: "the suite's own emulator mode (the *Emulated tests), HTTP transport only, on `cinder emulators:start`",
    start: () => devStack({ services: ["storage"], name: "go-storage-emulated" }),
    run: (grep) =>
      goTestEach({
        suite: "go-storage-emulated",
        dir: "gcg-storage/storage",
        list: grep ?? "Emulated$",
        skip: GO_GRPC_ONLY,
        sub: "/^http$",
        env: { STORAGE_EMULATOR_HOST: `http://${at("storage")}`, STORAGE_EMULATOR_HOST_GRPC: "127.0.0.1:9", GCLOUD_TESTS_GOLANG_PROJECT_ID: PROJECT },
        seconds: 12,
      }),
  },
  {
    name: "go-admin",
    repo: "firebase/firebase-admin-go",
    tag: "v4.16.0",
    mode: `${EMULATOR} (the environment variables of the Admin SDK); the tests' own sign-in calls to www.googleapis.com go through google-front.mjs`,
    start: async () => {
      const data = join(GO_DIR, "firebase-admin-go", "testdata");
      copyFileSync(throwawayServiceAccount().file, join(data, "integration_cert.json"));
      writeFileSync(join(data, "integration_apikey.txt"), "fake-api-key");
      return both(await devStack({ services: ["firestore", "auth", "storage", "database"], name: "go-admin" }), await googleFront("go-admin"));
    },
    run: (grep) =>
      goTest({
        suite: "go-admin",
        dir: "firebase-admin-go",
        pkgs: ["./integration/auth", "./integration/db", "./integration/firestore", "./integration/storage"],
        env: { FIRESTORE_EMULATOR_HOST: at("firestore"), FIREBASE_AUTH_EMULATOR_HOST: at("auth"), FIREBASE_STORAGE_EMULATOR_HOST: at("storage"), FIREBASE_DATABASE_EMULATOR_HOST: `localhost:${PORTS.database}`, FIREBASE_DATABASE_EMULATOR_NAMESPACE: PROJECT, HTTPS_PROXY: `http://127.0.0.1:${FRONT.proxy}`, CINDER_FRONT_CA: join(WORK, ".front", "ca.crt") },
        args: ["-p", "1", ...goOverlay("firebase-admin-go/integration/auth", "auth")],
        run: grep,
      }),
  },
];

// ------------------------------------------------------------------ Node server SDKs

const PG_STACK = async (name: string): Promise<Stack> =>
  spawnCinder([process.execPath, join(HERE, "wire-server.ts"), String(PORTS.firestore)], REPO, cleanEnv({ CINDER_DATABASE_URL: await freshDatabase() }), "wire ready", `cinder-${name}`);

// Newer dependencies are deprecated on Node 22; the Google suites turn a deprecation into an error unless told not to
// (MOCHA_THROW_DEPRECATION=false, their own switch).
const mochaBin = (dir: string) => ["mocha.js", "mocha"].map((n) => join(dir, "node_modules", "mocha", "bin", n)).find(existsSync)!;

async function mocha(o: { suite: string; cwd: string; /** Where mocha is installed, if not in cwd. */ bin?: string; files: string[]; args?: string[]; env: Record<string, string>; grep?: string; timeoutMs?: number }): Promise<Case[]> {
  const out = join(LOGS, `${o.suite}.json`);
  rmSync(out, { force: true });
  const r = await guarded(["node", mochaBin(o.bin ?? o.cwd), ...o.files, "--exit", ...(o.args ?? []), "--reporter", join(HERE, "..", "storage", "shims", "mocha-json-reporter.cjs"), ...(o.grep ? ["--grep", o.grep] : [])], {
    cwd: o.cwd,
    env: cleanEnv({ CONFORMANCE_RESULT_FILE: out, ...o.env }),
    timeoutMs: o.timeoutMs ?? 15 * MIN,
    log: o.suite,
  });
  if (!existsSync(out)) return [{ name: "(run)", status: "failed", message: r.timedOut ? "timed out, no report" : `mocha wrote no report (exit ${r.code}), see ${o.suite}.log` }];
  return parseMocha(out);
}

const ADMIN_DIR = join(WORK, "firebase-admin-node");
const adminSpecs = (suite: string, files: string[]) => (grep?: string) =>
  mocha({ suite, cwd: ADMIN_DIR, files: [...files, "test/integration/setup.ts"].map((f) => (f.includes("/") ? f : `test/integration/${f}`)), args: ["--slow", "5000", "--timeout", "20000", "--require", "ts-node/register"], env: frontEnv("node"), grep });
/** The key and API key files the suite's production mode reads: the throwaway account, a made-up API key. */
function adminResources() {
  copyFileSync(throwawayServiceAccount().file, join(ADMIN_DIR, "test", "resources", "key.json"));
  writeFileSync(join(ADMIN_DIR, "test", "resources", "apikey.txt"), "fake-api-key");
}

const node: Suite[] = [
  ...(
    [
      ["admin-node-auth-production", ["auth.spec.ts"]],
      ["admin-node-other", ["app.spec.ts", "functions.spec.ts", "security-rules.spec.ts"]],
    ] as const
  ).map(([name, files]): Suite => ({
    name,
    repo: "firebase/firebase-admin-node",
    tag: "v14.7.0",
    mode: FRONTED,
    start: async () => (adminResources(), both(await devStack({ services: ["auth", "firestore", "storage", "database"], name }), await googleFront(name))),
    run: adminSpecs(name, [...files]),
  })),
  {
    name: "nodejs-firestore-production",
    repo: "googleapis/nodejs-firestore",
    tag: "v8.3.0",
    mode: "the suite's own production mode; google-front.mjs answers for firestore.googleapis.com and forwards to a Cinder wire server",
    start: async () => both(await PG_STACK("nodejs-firestore-production"), await googleFront("nodejs-firestore-production")),
    run: async (grep) => {
      const env = { ...frontEnv("node"), MOCHA_THROW_DEPRECATION: "false", GCLOUD_PROJECT: PROJECT, PROJECT_ID: PROJECT };
      const go = (suite: string, files: string[], g = grep) => mocha({ suite, cwd: join(WORK, "nodejs-firestore"), files: files.map((f) => `build/system-test/${f}.js`), args: ["--timeout", "60000"], env, grep: g, timeoutMs: 15 * MIN });
      // firestore.js defines the describe.skipEnterprise that tracing.js uses. Its "E2E" tests read their spans back from Google Cloud Trace and are left out by name.
      return [...(await go("nodejs-firestore-production", ["firestore", "pipeline", "query"])), ...(await go("nodejs-firestore-tracing", ["firestore", "tracing"], "IN-MEMORY"))];
    },
  },
  {
    name: "nodejs-firestore-samples",
    repo: "googleapis/nodejs-firestore",
    tag: "v8.3.0",
    mode: "the samples' own tests (samples/test), production mode through google-front.mjs",
    start: async () => both(await PG_STACK("nodejs-firestore-samples"), await googleFront("nodejs-firestore-samples")),
    run: (grep) => {
      // The samples require "@google-cloud/firestore": the built checkout itself, found through NODE_PATH.
      const lib = join(WORK, "samples-node-path");
      mkdirSync(join(lib, "@google-cloud"), { recursive: true });
      const link = join(lib, "@google-cloud", "firestore");
      if (!existsSync(link)) symlinkSync(join(WORK, "nodejs-firestore"), link);
      const dir = join(WORK, "nodejs-firestore");
      return mocha({ suite: "nodejs-firestore-samples", cwd: join(dir, "samples"), bin: dir, files: ["test"], args: ["--timeout", "60000"], env: { ...frontEnv("node"), NODE_PATH: `${lib}:${join(dir, "node_modules")}`, GCLOUD_PROJECT: PROJECT, GOOGLE_CLOUD_PROJECT: PROJECT }, grep });
    },
  },
  {
    name: "nodejs-storage",
    repo: "googleapis/nodejs-storage",
    tag: "v7.19.0",
    mode: "the suite's own production mode; google-front.mjs answers for storage.googleapis.com and forwards to `cinder emulators:start` (which lets a suite make plain buckets); shims/pubsub-stub.cjs answers the topic its first hook makes",
    start: async () => both(await devStack({ services: ["storage", "auth"], name: "nodejs-storage" }), await googleFront("nodejs-storage")),
    run: (grep) =>
      mocha({
        suite: "nodejs-storage",
        cwd: join(CONF, "nodejs-storage"),
        files: ["build/cjs/system-test"],
        args: ["--timeout", "20000", "--require", join(HERE, "shims", "pubsub-stub.cjs")],
        env: { ...frontEnv("node"), PUBSUB_EMULATOR_HOST: "127.0.0.1:28085", MOCHA_THROW_DEPRECATION: "false", PROJECT_ID: PROJECT, GCLOUD_PROJECT: PROJECT, GOOGLE_CLOUD_PROJECT: PROJECT },
        grep,
        timeoutMs: 25 * MIN,
      }),
  },
];

// ------------------------------------------------------------------ firebase-tools and firebase-functions

const TOOLS_DIR = join(WORK, "firebase-tools");
const TOOLS = { repo: "firebase/firebase-tools", tag: "v15.11.0" };
const STORAGE_IT = "scripts/storage-emulator-integration";

const tools: Suite[] = [
  {
    // Not listed: firebase-js-sdk.test.ts and persistence.test.ts load the SDK from www.gstatic.com; rules/*.test.ts
    // drive the emulator's own Java rules runtime in process.
    name: "firebase-tools-storage",
    ...TOOLS,
    mode: "the tests start `firebase emulators:start` themselves; shims/bin/firebase runs `cinder emulators:start` (ports 9199, 9099, 4000 of their firebase.json)",
    run: async (grep) => {
      const env = { PATH: `${join(HERE, "shims", "bin")}:${process.env.PATH}`, CINDER_BIN: join(REPO, "packages", "cli", "src", "bin.ts"), CINDER_SHIM_STATE: mkdtempSync(join(tmpdir(), "cinder-conf8-")), CINDER_DATABASE_URL: await freshDatabase(), GOOGLE_APPLICATION_CREDENTIALS: throwawayServiceAccount().file };
      const out: Case[] = [];
      for (const f of ["internal/tests.ts", "multiple-targets/tests.ts", "import/tests.ts", "conformance/firebase.endpoints.test.ts", "conformance/gcs.endpoints.test.ts", "conformance/gcs-js-sdk.test.ts"])
        out.push(...(await mocha({ suite: `firebase-tools-storage-${f.replace(/\W/g, "-")}`, cwd: TOOLS_DIR, files: [`${STORAGE_IT}/${f}`], env, grep, timeoutMs: 6 * MIN })));
      return out;
    },
  },
  {
    name: "firebase-tools-auth",
    ...TOOLS,
    mode: "src/emulator/auth/*.spec.ts, the Auth emulator's own specs; shims/auth-emulator-app.cjs sends their requests to `cinder emulators:start`",
    start: () => devStack({ project: "example", services: ["auth"], name: "firebase-tools-auth" }),
    run: (grep) =>
      mocha({ suite: "firebase-tools-auth", cwd: TOOLS_DIR, files: ["src/emulator/auth/*.spec.ts"], args: ["--require", join(HERE, "shims", "auth-emulator-app.cjs")], env: { CINDER_AUTH_URL: `http://${at("auth")}` }, grep, timeoutMs: 15 * MIN }),
  },
  {
    name: "firebase-functions",
    repo: "firebase/firebase-functions",
    tag: "v7.4.1",
    mode: "the SDK's specs for the modules Cinder replaces, imports sent to packages/functions by shims/functions-sdk.ts, on Bun",
    run: async (grep) => {
      const dir = join(WORK, "firebase-functions");
      const p = (v: string, names: string[]) => names.map((n) => `spec/${v}/providers/${n}.spec.ts`);
      const files = ["spec/logger.spec.ts", "spec/params/params.spec.ts", "spec/v1/cloud-functions.spec.ts", "spec/v1/function-builder.spec.ts", "spec/v2/options.spec.ts", ...p("v1", ["auth", "database", "firestore", "https", "httpsAsync", "pubsub", "storage", "tasks"]), ...p("v2", ["database", "firestore", "https", "httpsAsync", "identity", "pubsub", "scheduler", "storage", "tasks"])];
      const cases: Case[] = [];
      // One process per file: the specs share the SDK's global options.
      for (const f of files) {
        const suite = `firebase-functions-${f.slice(5).replace(/\W/g, "-")}`;
        const out = join(LOGS, `${suite}.json`);
        rmSync(out, { force: true });
        const r = await guarded([process.execPath, "--preload", join(HERE, "shims", "functions-sdk.ts"), join(dir, "node_modules", "mocha", "bin", "mocha.js"), "--no-config", "--file", "./mocha/setup.ts", f, "--exit", "--reporter", join(HERE, "..", "storage", "shims", "mocha-json-reporter.cjs"), ...(grep ? ["--grep", grep] : [])], { cwd: dir, env: cleanEnv({ CONFORMANCE_RESULT_FILE: out, CINDER_FF_DIR: dir }), timeoutMs: 2 * MIN, log: suite });
        cases.push(...(existsSync(out) ? parseMocha(out).map((c) => ({ ...c, name: `${f.slice(5)}: ${c.name}` })) : [{ name: `${f.slice(5)}: (run)`, status: "failed" as const, message: `no report (exit ${r.code}), see ${suite}.log` }]));
      }
      return cases;
    },
  },
];

// ------------------------------------------------------------------ Python

async function pytest(o: { suite: string; venv: string; cwd: string; args: string[]; env: Record<string, string>; grep?: string }): Promise<Case[]> {
  const out = join(LOGS, `${o.suite}.xml`);
  rmSync(out, { force: true });
  const r = await guarded([join(CONF, o.venv, "bin", "python"), "-m", "pytest", ...o.args, "-q", "-rs", "--timeout=60", `--junitxml=${out}`, "-p", "no:cacheprovider", ...(o.grep ? ["-k", o.grep] : [])], { cwd: o.cwd, env: cleanEnv({ PYTHONDONTWRITEBYTECODE: "1", ...o.env }), timeoutMs: 25 * MIN, log: o.suite });
  if (!existsSync(out)) return [{ name: "(run)", status: "failed", message: r.timedOut ? "timed out, no report" : `pytest wrote no report (exit ${r.code}), see ${o.suite}.log` }];
  return parseJunit(out);
}

const python: Suite[] = [
  {
    name: "python-firestore-production",
    repo: "googleapis/python-firestore",
    tag: "v2.23.0",
    mode: "the suite's own production mode; google-front.mjs answers for firestore.googleapis.com and forwards to a Cinder wire server",
    start: async () => both(await PG_STACK("python-firestore-production"), await googleFront("python-firestore-production")),
    run: (grep) =>
      pytest({ suite: "python-firestore-production", venv: "venv-firestore", cwd: join(CONF, "python-firestore"), args: ["tests/system/test_system.py", "tests/system/test_system_async.py"], env: { ...frontEnv("other"), FIRESTORE_APPLICATION_CREDENTIALS: throwawayServiceAccount().file, GOOGLE_CLOUD_PROJECT: PROJECT }, grep }),
    skipReason: (c) => c.message,
  },
  {
    name: "admin-python-other",
    repo: "firebase/firebase-admin-python",
    tag: "v7.8.0",
    mode: "test_db.py, test_storage.py: the suite's production mode through google-front.mjs",
    start: async () => both(await devStack({ services: ["auth", "storage", "database"], name: "admin-python-other" }), await googleFront("admin-python-other")),
    run: (grep) => {
      const key = join(WORK, ".apikey");
      writeFileSync(key, "fake-api-key");
      return pytest({ suite: "admin-python-other", venv: "venv-admin", cwd: join(CONF, "firebase-admin-python"), args: ["integration/test_db.py", "integration/test_storage.py", "--cert", throwawayServiceAccount().file, "--apikey", key], env: frontEnv("other"), grep });
    },
    skipReason: (c) => c.message,
  },
];

export const SUITES: Suite[] = [...js, ...go, ...node, ...tools, ...python];
