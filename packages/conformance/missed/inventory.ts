// Every test file of the pinned checkouts, each with one class and, where it was run, the runner that did:
//
//   run          run before this folder existed (packages/conformance/{auth,database,firestore-web,...})
//   run-missed   missed by those, run by run-missed.ts
//   client-only  a unit test of the client itself; it never talks to a server (or only to a fake inside the test)
//   not-offered  tests a product or tool Cinder does not offer (listed in the reason)
//   needs-google cannot run without real Google services or files from Google's servers
//
// Test files are read from git (what the pinned commit holds) and counted when they define a test.
//   bun inventory.ts      writes ../results/inventory.json and prints the table
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { CONF, RESULTS, WORK } from "./lib";

type Class = "run" | "run-missed" | "client-only" | "not-offered" | "needs-google";
type Rule = [pattern: RegExp, cls: Class, why: string];
interface Repo {
  repo: string;
  dir: string;
  /** Only this folder of the repository belongs to the product (google-cloud-go holds every Google API). */
  only?: RegExp;
  rules: Rule[];
}

const M = "run-missed.ts --suite ";
const NOT = (products: string): Rule => [new RegExp(`^packages/(${products})/`), "not-offered", "product Cinder does not offer"];

const repos: Repo[] = [
  {
    repo: "firebase/firebase-js-sdk",
    dir: join(WORK, "firebase-js-sdk"),
    rules: [
      NOT("ai|analytics|analytics-compat|app-check|app-check-compat|crashlytics|data-connect|installations|installations-compat|messaging|messaging-compat|performance|performance-compat|remote-config|remote-config-compat"),
      [/^packages\/firestore\/test\/integration\//, "run", `firestore-web (browser, node); skipped groups again with ${M}firestore-web-production-*`],
      [/^packages\/firestore\/test\/lite\//, "run", `firestore-web (node); browser with ${M}firestore-lite-browser`],
      [/^packages\/firestore\//, "client-only", "unit tests of the local store, query engine and serializer"],
      [/^packages\/firestore-compat\/test\//, "run-missed", `${M}firestore-compat-node,firestore-compat-browser`],
      [/^packages\/auth\/test\/integration\/flows\//, "run", "auth (node, browser)"],
      [/^packages\/auth\/test\/integration\/webdriver\/(anonymous|persistence)\.test/, "run-missed", `${M}auth-webdriver`],
      [/^packages\/auth\/test\/integration\/webdriver\//, "needs-google", "popup, redirect and the v8 SDK load scripts from apis.google.com and www.gstatic.com"],
      [/^packages\/auth-compat\/test\/integration\/flows\//, "run-missed", `${M}auth-compat-node,auth-compat-browser`],
      [/^packages\/auth-compat\/test\/integration\//, "needs-google", "popup and redirect load scripts from apis.google.com"],
      [/^packages\/auth(-compat)?\//, "client-only", "unit tests with a mocked fetch"],
      [/^packages\/database(-compat)?\//, "run", "database (node, browser)"],
      [/^packages\/functions\//, "run", `functions (node); browser with ${M}functions-browser`],
      [/^packages\/functions-compat\//, "run-missed", `${M}functions-compat-node,functions-compat-browser`],
      [/^packages\/storage\/test\/(integration|node\/stream)/, "run", `storage (node); browser with ${M}storage-browser`],
      [/^packages\/storage\/test\/browser\//, "run-missed", `${M}storage-browser`],
      [/^packages\/storage-compat\/test\/integration\//, "run-missed", `${M}storage-compat-node,storage-compat-browser (all 8 failed in the earlier storage runner)`],
      [/^packages\/storage(-compat)?\//, "client-only", "unit tests with a mocked connection"],
      [/^packages\/rules-unit-testing\//, "run", "rules"],
      [/^packages\/(app|app-compat|component|logger|util|template|firebase)\//, "client-only", "the app container and helpers, no server"],
      [/^(integration\/compat-interop|repo-scripts|scripts)\//, "client-only", "package layout and build checks, no server"],
      [/^e2e\/smoke-tests\//, "needs-google", "the published npm packages against a real Firebase project"],
    ],
  },
  {
    repo: "firebase/firebase-admin-node",
    dir: join(WORK, "firebase-admin-node"),
    rules: [
      [/^test\/integration\/auth\.spec/, "run", `auth; skipped groups again with ${M}admin-node-auth-production`],
      [/^test\/integration\/firestore\.spec/, "run", "admin-firestore"],
      [/^test\/integration\/database\.spec/, "run", "database"],
      [/^test\/integration\/storage\.spec/, "run", "storage"],
      [/^test\/integration\/(app|functions|security-rules)\.spec/, "run-missed", `${M}admin-node-other`],
      [/^test\/integration\/postcheck\//, "client-only", "imports of the packed npm module"],
      [/^test\/integration\//, "not-offered", "app-check, data-connect, installations, machine-learning, messaging, project-management, remote-config"],
      [/^test\//, "client-only", "unit tests with a mocked HTTP client"],
    ],
  },
  {
    repo: "googleapis/nodejs-firestore",
    dir: join(WORK, "nodejs-firestore"),
    rules: [
      [/^dev\/system-test\//, "run", `admin-firestore (emulator mode); production mode with ${M}nodejs-firestore-production`],
      [/^samples\/test\//, "run-missed", `${M}nodejs-firestore-samples`],
      [/^dev\/test\//, "client-only", "unit tests with a stubbed gRPC client"],
    ],
  },
  {
    repo: "googleapis/nodejs-storage",
    dir: join(CONF, "nodejs-storage"),
    rules: [
      [/^system-test\//, "run-missed", `${M}nodejs-storage (3 of its 239 tests passed in the earlier storage runner, 230 never started)`],
      [/^conformance-test\//, "needs-google", "retry tests that need Google's storage-testbench server, which injects faults"],
      [/^samples\//, "not-offered", "sample scripts for buckets, IAM, KMS, Pub/Sub, HMAC keys, retention; they need a Google project"],
      [/^test\//, "client-only", "unit tests with stubbed requests"],
      [/^internal-tooling\//, "client-only", "benchmark tooling"],
    ],
  },
  {
    repo: "googleapis/python-firestore",
    dir: join(CONF, "python-firestore"),
    rules: [
      [/^tests\/system\/(test_system|test_system_async)\.py/, "run", `polyglot (emulator mode); production mode with ${M}python-firestore-production`],
      [/^tests\/system\//, "run", "polyglot (pipelines: every test is skipped, Enterprise edition only)"],
      [/^tests\/unit\//, "client-only", "unit tests with mocks"],
    ],
  },
  {
    repo: "firebase/firebase-admin-python",
    dir: join(CONF, "firebase-admin-python"),
    rules: [
      [/^integration\/test_(auth|firestore|firestore_async|tenant_mgt)\.py/, "run", "polyglot"],
      [/^integration\/test_(db|storage)\.py/, "run-missed", `${M}admin-python-other`],
      [/^integration\/test_functions\.py/, "not-offered", "Cloud Tasks queues"],
      [/^integration\//, "not-offered", "instance ID, messaging, ML, project management"],
      [/^tests\//, "client-only", "unit tests with mocks"],
    ],
  },
  {
    repo: "firebase/firebase-functions",
    dir: join(WORK, "firebase-functions"),
    rules: [
      [/^spec\/(logger|params\/params|v1\/cloud-functions|v1\/function-builder|v2\/options)\.spec/, "run-missed", `${M}firebase-functions`],
      [/^spec\/v1\/providers\/(auth|database|firestore|https|pubsub|storage|tasks|httpsAsync|fixtures)\b.*\.spec/, "run-missed", `${M}firebase-functions`],
      [/^spec\/v2\/providers\/(database|firestore|https|identity|pubsub|scheduler|storage|tasks)\.spec/, "run-missed", `${M}firebase-functions`],
      [/^spec\/v[12]\/providers\//, "not-offered", "triggers of Alerts, Eventarc, Remote Config, Test Lab, Analytics, Data Connect, AI"],
      [/^spec\//, "client-only", "the SDK's own loader, encoders and deploy manifest"],
      [/^(integration_test|scripts)\//, "needs-google", "deploys functions to a real project, or tests the SDK's deploy manifest"],
    ],
  },
  {
    repo: "firebase/firebase-tools",
    dir: join(WORK, "firebase-tools"),
    rules: [
      [/^src\/emulator\/auth\//, "run-missed", `${M}firebase-tools-auth`],
      [/^scripts\/storage-emulator-integration\/(conformance\/(firebase\.endpoints|gcs\.endpoints|gcs-js-sdk)|internal|import|multiple-targets)/, "run-missed", `${M}firebase-tools-storage`],
      [/^scripts\/storage-emulator-integration\/conformance\//, "needs-google", "a browser page on example.com that loads the SDK from www.gstatic.com (same calls: storage-compat-browser)"],
      [/^scripts\/storage-emulator-integration\/rules\//, "client-only", "calls the emulator's own rules runtime in process (Cinder's engine: packages/rules, diffed against the emulator)"],
      [/^scripts\/(emulator-tests|triggers-end-to-end-tests|emulator-import-export-tests)\//, "not-offered", "drive the firebase CLI and its own emulator processes (functions runtime, Pub/Sub, import and export)"],
      [/^(scripts|firebase-vscode)\//, "not-offered", "the firebase CLI's deploys, hosting, extensions, Data Connect, web frameworks, VS Code"],
      [/^src\//, "client-only", "unit tests of the CLI and its emulators with mocks"],
    ],
  },
  {
    repo: "firebase/firebase-admin-go",
    dir: join(CONF, "go", "firebase-admin-go"),
    rules: [
      [/^integration\/(auth|db|firestore|storage)\//, "run-missed", `${M}go-admin`],
      [/^integration\//, "not-offered", "instance ID, messaging"],
      [/./, "client-only", "unit tests with a mocked server"],
    ],
  },
  {
    repo: "googleapis/google-cloud-go (firestore)",
    dir: join(CONF, "go", "gcg-firestore"),
    only: /^firestore\//,
    rules: [
      [/^firestore\/(integration_test|bulkwriter_integration)/, "run-missed", `${M}go-firestore`],
      [/_integration_test\.go$/, "run-missed", `${M}go-firestore`],
      [/./, "client-only", "unit tests with a mock server"],
    ],
  },
  {
    repo: "googleapis/google-cloud-go (storage)",
    dir: join(CONF, "go", "gcg-storage"),
    only: /^storage\//,
    rules: [
      [/^storage\/(client_test|trace_test)\.go$/, "run-missed", `${M}go-storage-emulated`],
      [/^storage\/integration_test\.go$/, "needs-google", "TestMain makes zonal (RAPID) buckets over gRPC before any test and stops without them"],
      [/^storage\/(retry_conformance_test|emulator_test|.*benchmark.*)/, "needs-google", "needs Google's storage-testbench server"],
      [/^storage\/(control|dataflux|experimental|internal)\//, "not-offered", "Storage Control, Dataflux and the gRPC API"],
      [/./, "client-only", "unit tests with a mock transport"],
    ],
  },
];

const FILE = /(\.(test|spec)\.[cm]?[jt]sx?$|_test\.go$|(^|\/)test_[^/]*\.py$|(^|\/)tests?\.ts$|^dev\/system-test\/[^/]*\.ts$|^system-test\/[^/]*\.ts$|^conformance-test\/[^/]*\.ts$|^test\/[^/]*\.ts$|^dev\/test\/[^/]*\.ts$|^samples\/.*test[^/]*\.js$)/;
const DEFINES = /(^|[^\w.])(it|test|describe|apiDescribe|specTest|describeSpec|emulatorOnly\.it)(\.\w+)*\s*(\(|<)|^func (Test|Fuzz|Benchmark|Example)\w*\(|^\s*(async )?def test_|invokeTest|parametrizedTest/m;

const files: { repo: string; file: string; class: Class; why: string }[] = [];
const unclassified: string[] = [];
const pins: Record<string, string> = {};
for (const r of repos) {
  const git = (...a: string[]) => execFileSync("git", ["-C", r.dir, ...a], { encoding: "utf8", maxBuffer: 64 << 20 });
  pins[r.repo] = git("rev-parse", "--short=12", "HEAD").trim();
  for (const f of git("ls-files").split("\n")) {
    if (!FILE.test(f) || (r.only && !r.only.test(f)) || /node_modules|\/fixtures\/|^\.github\//.test(f)) continue;
    if (!DEFINES.test(readFileSync(join(r.dir, f), "utf8"))) continue;
    const rule = r.rules.find(([p]) => p.test(f));
    if (!rule) unclassified.push(`${r.repo} ${f}`);
    else files.push({ repo: r.repo, file: f, class: rule[1], why: rule[2] });
  }
}
if (unclassified.length) {
  console.error(`no rule for:\n${unclassified.join("\n")}`);
  process.exit(1);
}

const classes: Class[] = ["run", "run-missed", "client-only", "not-offered", "needs-google"];
const count = (repo: string | null, c?: Class) => files.filter((f) => (!repo || f.repo === repo) && (!c || f.class === c)).length;
const table = [...repos.map((r) => r.repo), null].map((repo) => ({ repo: repo ?? "total", files: count(repo), ...Object.fromEntries(classes.map((c) => [c, count(repo, c)])) }));
writeFileSync(join(RESULTS, "inventory.json"), JSON.stringify({ classes: { run: "run before by another runner", "run-missed": "missed before, run by packages/conformance/missed", "client-only": "never talks to a server", "not-offered": "a product or tool Cinder does not offer", "needs-google": "needs real Google services" }, pins, table, files }, null, 1) + "\n");
const row = (cells: unknown[]) => `| ${cells.join(" | ")} |`;
console.log([row(["repository", "test files", ...classes]), row(["---", ...Array(classes.length + 1).fill("---:")]), ...table.map((t) => row(Object.values(t)))].join("\n"));
