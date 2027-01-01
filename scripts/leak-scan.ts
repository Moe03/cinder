#!/usr/bin/env bun
// Leak scanner for the cinder repository. Fails (exit 1) when a file that would be published contains
// something that looks like a secret, a private host, an IP address, a personal email address, a cloud
// project id, a production-style document id, or an entry from the private denylist.
//
//   bun scripts/leak-scan.ts              scan every file git would publish (tracked + untracked, not ignored)
//   bun scripts/leak-scan.ts --staged     scan only files staged for commit
//   bun scripts/leak-scan.ts --history    also scan every line ever added in git history, and every commit's
//                                         message and author/committer identity (see commitMeta below)
//   bun scripts/leak-scan.ts --json       machine-readable output
//   bun scripts/leak-scan.ts path ...     scan only these files or folders
//
// Private denylist: names and identifiers that must never appear but must not be published either.
// Read from reports/leak-denylist.txt (gitignored) or the LEAK_SCAN_DENYLIST environment variable
// (CI passes it from a repository secret). One entry per line; "#" starts a comment; plain entries match
// case-insensitively on word boundaries; "re:" entries are regular expressions (flag i).
//
// Allowlist for intended values (test fixtures, documentation examples): scripts/leak-scan.allow.json,
// or a "leak-scan:allow" comment on the same line. Every allowlist entry needs a reason.
//
// External scanners: when gitleaks or trufflehog is already installed it is run as well (never downloaded).

import { existsSync, readFileSync, statSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

type Severity = "secret" | "private" | "review";
interface Rule {
  id: string;
  severity: Severity;
  re: RegExp;
  /** Return false to drop a match (for checks a regex cannot express). */
  keep?: (match: string, line: string, path: string) => boolean;
  /** Rule does not apply to test files. */
  skipTests?: boolean;
  /** Rule does not apply to lockfiles. */
  skipLockfiles?: boolean;
}
interface Hit {
  path: string;
  line: number;
  col: number;
  rule: string;
  severity: Severity;
  match: string;
  source: "tree" | "history";
  commit?: string;
}
interface AllowEntry {
  rule?: string;
  path?: string;
  match?: string;
  regex?: string;
  reason: string;
}

// ---------- helpers ----------

function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

const TEST_PATH = /(^|\/)(__tests__|tests?|fixtures?|scenarios|mocks?)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)mock[A-Z][^/]*\.[jt]s$/;
const LOCKFILE = /(^|\/)(bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/;
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|jar|woff2?|ttf|otf|eot|mp[34]|wav|ogg|wasm|lockb|sqlite|db)$/i;
const SKIP_PATH = /(^|\/)(node_modules|dist|\.git|\.emulator|coverage)\//;

const RESERVED_EMAIL_DOMAIN =
  /(^|\.)(example\.(com|org|net)|example|test|invalid|localhost|local)$/i;
const ALLOWED_SERVICE_EMAILS = new Set([
  // Google's public token-signing service account (part of the public JWKS URL contract).
  "securetoken@system.gserviceaccount.com",
]);

function isPublicIpLiteral(ip: string): boolean {
  const o = ip.split(".").map(Number);
  if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = o;
  if (a === 127 || a === 0) return false; // loopback, "this network"
  if (ip === "255.255.255.255") return false;
  if (a === 192 && b === 0 && c === 2) return false; // RFC 5737 TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a === 169 && b === 254 && c === 169 && o[3] === 254) return false; // cloud metadata address (SSRF guards)
  return true; // private ranges (10/8, 172.16/12, 192.168/16) are reported too: they map internal networks
}

// Sequential alphabets (base64/base32 tables), AWS documentation examples, "synthetic-..." fixture values.
const KNOWN_PLACEHOLDER = /ABCDEFGH|abcdefgh|01234567|EXAMPLE|synthetic|placeholder|dummy|not-a-real/i;
// Well-known public digests (for example SHA-256 of the empty string, used by AWS SigV4).
const PUBLIC_HASHES = new Set([
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "da39a3ee5e6b4b0d3255bfef95601890afd80709",
]);

// ---------- rules ----------

const RULES: Rule[] = [
  // Credentials with a recognisable shape.
  { id: "pem-private-key", severity: "secret", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g },
  { id: "aws-access-key", severity: "secret", re: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}\b/g, keep: (m) => !m.endsWith("EXAMPLE") },
  { id: "google-api-key", severity: "secret", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: "google-oauth-secret", severity: "secret", re: /\bGOCSPX-[0-9A-Za-z_-]{20,}/g },
  { id: "gcp-service-account", severity: "secret", re: /"private_key_id"\s*:\s*"[0-9a-f]{20,}"/g },
  { id: "github-token", severity: "secret", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g },
  { id: "slack-token", severity: "secret", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { id: "slack-webhook", severity: "secret", re: /hooks\.slack\.com\/services\/[A-Za-z0-9/]+/g },
  { id: "openai-anthropic-key", severity: "secret", re: /\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g },
  { id: "stripe-key", severity: "secret", re: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { id: "stripe-webhook-secret", severity: "secret", re: /\bwhsec_[A-Za-z0-9]{20,}/g },
  { id: "twilio-sid", severity: "secret", re: /\b(?:AC|SK)[0-9a-f]{32}\b/g },
  { id: "sendgrid-key", severity: "secret", re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g },
  { id: "npm-token", severity: "secret", re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  {
    id: "jwt",
    severity: "secret",
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/g,
  },
  {
    id: "url-credentials",
    severity: "secret",
    re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"`]+:([^\s@/'"`]+)@[^\s'"`]+/gi,
    keep: (m) => {
      const pw = /:\/\/[^:]+:([^@]+)@/.exec(m)?.[1] ?? "";
      // ${...} templates, obvious placeholders and throwaway local passwords are fine.
      return !/^(\$\{|<|\*+$|x+$|password$|pass$|pw$|secret$|postgres$|test$|bench$|cinder$|changeme$)/i.test(pw);
    },
  },
  {
    id: "assigned-secret",
    severity: "secret",
    re: /\b(?:secret|password|passwd|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["'`]([^"'`\s]{12,})["'`]/gi,
    keep: (m) => {
      const v = /["'`]([^"'`]+)["'`]\s*$/.exec(m)?.[1] ?? "";
      if (/^\$\{|^process\.env|^<|^(test|dev|local|example|dummy|fake|placeholder)/i.test(v)) return false;
      return entropy(v) >= 3.5;
    },
    skipTests: true,
  },
  {
    id: "high-entropy",
    severity: "secret",
    re: /(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_=-]{32,}(?![A-Za-z0-9+/_=-])/g,
    keep: (m) => {
      if (/^[a-z_-]+$/i.test(m)) return false; // identifiers, words
      if (KNOWN_PLACEHOLDER.test(m)) return false;
      if (/\/[a-z]{3,}\//.test(m)) return false; // paths
      if (/^[0-9a-f]+$/i.test(m) && PUBLIC_HASHES.has(m.toLowerCase())) return false;
      if (!/[0-9]/.test(m) || !/[A-Za-z]/.test(m)) return false;
      if (/^[0-9a-f]+$/i.test(m)) return m.length >= 40 && entropy(m) >= 3.6; // hex: checksums, keys
      return entropy(m) >= 4.4;
    },
    skipLockfiles: true,
    // Test files hold fixed fixture secrets and published test vectors; shaped-secret rules above still
    // apply to them, so a real pasted key (AKIA..., sk-..., ghp_..., PEM) is still caught.
    skipTests: true,
  },

  // Private infrastructure and people.
  {
    id: "ip-address",
    severity: "private",
    re: /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])/g,
    keep: (m, _line, path) => {
      if (m === "1.2.3.4" || m === "4.3.2.1") return false; // conventional placeholders
      if (!isPublicIpLiteral(m)) return false;
      // Private ranges inside tests are synthetic (rate-limit and proxy tests).
      if (TEST_PATH.test(path) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(m)) return false;
      return true;
    },
  },
  {
    id: "email",
    severity: "private",
    re: /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}\b/g,
    keep: (m, _line, path) => {
      const domain = m.split("@")[1]!.toLowerCase();
      if (ALLOWED_SERVICE_EMAILS.has(m.toLowerCase())) return false;
      if (RESERVED_EMAIL_DOMAIN.test(domain)) return false;
      // One- or two-letter domains in tests (m@x.com, owner@a.com) are placeholders.
      if (TEST_PATH.test(path) && /^[a-z]{1,2}\.[a-z]{2,3}$/.test(domain)) return false;
      return true;
    },
  },
  { id: "brand-reference", severity: "review", re: /convocore/gi },
  {
    id: "firebase-project-id",
    severity: "private",
    re: /\b[a-z][a-z0-9-]{4,28}[a-z0-9]\.(?:firebaseapp\.com|firebaseio\.com|web\.app|appspot\.com|firebasestorage\.app)\b|\bprojects\/[a-z][a-z0-9-]{4,28}[a-z0-9](?=\/databases\b)/g,
    keep: (m) => !/^(?:projects\/)?(demo-|test-|example|my-?app\b|my-project|your-|someone-else|other-project)/.test(m),
  },
  {
    id: "project-id-literal",
    severity: "private",
    re: /\b(?:projectId|project_id|GCLOUD_PROJECT|GOOGLE_CLOUD_PROJECT|storageBucket|authDomain)["']?\s*[:=]\s*["'`]([^"'`]+)["'`]/g,
    keep: (m) => {
      const v = /["'`]([^"'`]+)["'`]\s*$/.exec(m)?.[1] ?? "";
      return !/^(\$\{|<|demo-|test|example|my-?app|my-|your-|p$|local)/.test(v) && v.length > 3;
    },
  },
  {
    // Firestore auto ids are 20 chars, Firebase Auth uids 28: mixed case plus digits. Real ones in
    // non-test code are almost always copied from production.
    id: "document-id",
    severity: "private",
    re: /(?<![A-Za-z0-9_$-])[A-Za-z0-9]{20,28}(?![A-Za-z0-9_$-])/g,
    keep: (m) =>
      /[a-z]/.test(m) &&
      /[A-Z]/.test(m) &&
      (m.match(/[0-9]/g)?.length ?? 0) >= 2 &&
      !/[a-z]{6,}/.test(m) && // camelCase identifiers have long lowercase runs; random ids do not
      entropy(m) >= 3.8,
    skipTests: true,
    skipLockfiles: true,
  },
];

// ---------- denylist ----------

function loadDenylist(): { rules: Rule[]; source: string | null } {
  let text: string | null = null;
  let source: string | null = null;
  if (process.env.LEAK_SCAN_DENYLIST?.trim()) {
    text = process.env.LEAK_SCAN_DENYLIST;
    source = "LEAK_SCAN_DENYLIST";
  } else {
    const file = process.env.LEAK_SCAN_DENYLIST_FILE ?? join(ROOT, "reports", "leak-denylist.txt");
    if (existsSync(file)) {
      text = readFileSync(file, "utf8");
      source = relative(ROOT, file);
    }
  }
  if (!text) return { rules: [], source: null };
  const rules: Rule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const entry = raw.trim();
    if (!entry || entry.startsWith("#")) continue;
    let re: RegExp;
    if (entry.startsWith("re:")) re = new RegExp(entry.slice(3), "gi");
    else {
      const esc = entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "[\\s_-]+");
      re = new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`, "gi");
    }
    // The denylist entry itself is never printed in CI logs; see redact().
    rules.push({ id: "denylist", severity: "private", re });
  }
  return { rules, source };
}

// ---------- allowlist ----------

function loadAllowlist(): AllowEntry[] {
  const file = join(ROOT, "scripts", "leak-scan.allow.json");
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { allow: AllowEntry[] };
  for (const e of parsed.allow) {
    if (!e.reason?.trim()) throw new Error(`leak-scan.allow.json: entry without a reason: ${JSON.stringify(e)}`);
    if (!e.path && !e.match && !e.regex) throw new Error(`leak-scan.allow.json: entry needs path, match or regex: ${JSON.stringify(e)}`);
  }
  return parsed.allow;
}

function allowed(hit: Hit, lineText: string, allow: AllowEntry[]): boolean {
  if (/leak-scan:allow\b/.test(lineText)) return true;
  for (const e of allow) {
    if (e.rule && e.rule !== hit.rule) continue;
    if (e.path && !new Bun.Glob(e.path).match(hit.path)) continue;
    if (e.match && e.match !== hit.match) continue;
    if (e.regex && !new RegExp(e.regex).test(hit.match)) continue;
    return true;
  }
  return false;
}

// ---------- file selection ----------

function git(args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
  return r.stdout.toString();
}

function walk(dir: string, out: string[]) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const rel = relative(ROOT, p);
    if (SKIP_PATH.test(rel + "/")) continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(rel);
  }
}

function selectFiles(args: string[], staged: boolean): string[] {
  let files: string[];
  if (staged) files = git(["diff", "--cached", "--name-only", "--diff-filter=ACMR"]).split("\n");
  else files = git(["ls-files", "--cached", "--others", "--exclude-standard"]).split("\n");
  files = files.filter(Boolean);
  if (args.length) {
    const wanted: string[] = [];
    for (const a of args) {
      const abs = resolve(a);
      if (statSync(abs).isDirectory()) walk(abs, wanted);
      else wanted.push(relative(ROOT, abs));
    }
    const publishable = new Set(files);
    files = wanted.filter((f) => publishable.has(f));
  }
  return [...new Set(files)].filter((f) => !SKIP_PATH.test(f) && !BINARY_EXT.test(f) && existsSync(join(ROOT, f)));
}

// ---------- scanning ----------

// Files that legitimately describe what the scanner looks for.
const SELF = new Set(["scripts/leak-scan.ts", "scripts/leak-scan.allow.json"]);

function scanText(path: string, text: string, rules: Rule[], source: Hit["source"], commit?: string, lineBase = 0): Hit[] {
  if (text.includes("\u0000")) return []; // binary
  const isTest = TEST_PATH.test(path);
  const isLock = LOCKFILE.test(path);
  const hits: Hit[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.length > 20000) continue; // minified blobs
    for (const rule of rules) {
      if (SELF.has(path) && rule.id !== "denylist") continue;
      if (rule.skipTests && isTest) continue;
      if (rule.skipLockfiles && isLock) continue;
      rule.re.lastIndex = 0;
      for (const m of line.matchAll(rule.re)) {
        if (rule.keep && !rule.keep(m[0], line, path)) continue;
        hits.push({ path, line: lineBase + i + 1, col: (m.index ?? 0) + 1, rule: rule.id, severity: rule.severity, match: m[0], source, commit });
      }
    }
  }
  return hits;
}

function* historyAdditions(): Generator<{ commit: string; path: string; text: string }> {
  let out: string;
  try {
    out = git(["log", "--all", "-p", "--no-color", "--unified=0", "--format=commit %H"]);
  } catch {
    return; // no commits yet
  }
  let commit = "";
  let path = "";
  let buf: string[] = [];
  const flush = () => {
    if (path && buf.length) return { commit, path, text: buf.join("\n") };
    return null;
  };
  for (const line of out.split("\n")) {
    if (line.startsWith("commit ")) {
      const f = flush();
      if (f) yield f;
      commit = line.slice(7, 19);
      buf = [];
    } else if (line.startsWith("+++ ")) {
      const f = flush();
      if (f) yield f;
      path = line.startsWith("+++ b/") ? line.slice(6) : "";
      buf = [];
    } else if (line.startsWith("+") && !line.startsWith("+++")) buf.push(line.slice(1));
  }
  const f = flush();
  if (f) yield f;
}

/**
 * Commit metadata is published with the history too. Messages get every rule. Author and committer lines
 * ("Name <email>") get the shaped-secret rules and the private denylist only: a contributor's own address is
 * normal in an open-source history, a staff or customer name from the denylist is not.
 */
function* commitMeta(): Generator<{ commit: string; path: string; text: string; identity: boolean }> {
  let out: string;
  try {
    out = git(["log", "--all", "--no-color", "--format=%x00%H%x01%an <%ae>%n%cn <%ce>%x01%B"]);
  } catch {
    return; // no commits yet
  }
  for (const rec of out.split("\u0000")) {
    if (!rec.trim()) continue;
    const [hash = "", ids = "", msg = ""] = rec.split("\u0001");
    const commit = hash.slice(0, 12);
    yield { commit, path: "<commit identity>", text: ids, identity: true };
    yield { commit, path: "<commit message>", text: msg.replace(/\n+$/, ""), identity: false };
  }
}

function redact(hit: Hit): string {
  const m = hit.match;
  if (hit.rule === "denylist") return process.env.CI ? `[${m.length} chars]` : m;
  if (hit.severity !== "secret" || m.length <= 12) return m;
  return `${m.slice(0, 6)}...${m.slice(-4)} (${m.length} chars)`;
}

function runExternal(): { name: string; exitCode: number }[] {
  const results: { name: string; exitCode: number }[] = [];
  if (Bun.which("gitleaks")) {
    const r = Bun.spawnSync(["gitleaks", "dir", ROOT, "--no-banner", "--redact"], { stdout: "inherit", stderr: "inherit" });
    results.push({ name: "gitleaks", exitCode: r.exitCode ?? 1 });
  }
  if (Bun.which("trufflehog")) {
    const r = Bun.spawnSync(["trufflehog", "filesystem", ROOT, "--fail", "--no-update", "--only-verified"], {
      stdout: "inherit",
      stderr: "inherit",
    });
    results.push({ name: "trufflehog", exitCode: r.exitCode ?? 1 });
  }
  return results;
}

// ---------- main ----------

function main() {
  const argv = process.argv.slice(2);
  const json = argv.includes("--json");
  const staged = argv.includes("--staged");
  const history = argv.includes("--history");
  const noExternal = argv.includes("--no-external");
  const paths = argv.filter((a) => !a.startsWith("--"));

  const deny = loadDenylist();
  const rules = [...RULES, ...deny.rules];
  const allow = loadAllowlist();

  const hits: Hit[] = [];
  const files = selectFiles(paths, staged);
  for (const f of files) {
    const text = readFileSync(join(ROOT, f), "utf8");
    const lines = text.split(/\r?\n/);
    for (const h of scanText(f, text, rules, "tree")) if (!allowed(h, lines[h.line - 1] ?? "", allow)) hits.push(h);
  }
  if (history) {
    for (const chunk of historyAdditions()) {
      if (SKIP_PATH.test(chunk.path) || BINARY_EXT.test(chunk.path)) continue;
      const lines = chunk.text.split("\n");
      for (const h of scanText(chunk.path, chunk.text, rules, "history", chunk.commit)) {
        if (!allowed(h, lines[h.line - 1] ?? "", allow)) hits.push(h);
      }
    }
  }

  if (history) {
    const identityRules = rules.filter((r) => r.severity === "secret" || r.id === "denylist");
    for (const m of commitMeta()) {
      const lines = m.text.split("\n");
      for (const h of scanText(m.path, m.text, m.identity ? identityRules : rules, "history", m.commit)) {
        if (!allowed(h, lines[h.line - 1] ?? "", allow)) hits.push(h);
      }
    }
  }

  const external = noExternal ? [] : runExternal();

  if (json) {
    console.log(JSON.stringify({ files: files.length, denylist: deny.source, hits: hits.map((h) => ({ ...h, match: redact(h) })), external }, null, 2));
  } else {
    if (!deny.source) {
      console.warn("leak-scan: WARNING no private denylist (reports/leak-denylist.txt or LEAK_SCAN_DENYLIST); staff, customer and internal names are not checked.");
    }
    for (const h of hits) {
      const where = h.source === "history" ? `${h.commit}:${h.path}:+${h.line}` : `${h.path}:${h.line}:${h.col}`;
      console.log(`${where}  ${h.severity}/${h.rule}  ${redact(h)}`);
    }
    const byRule = new Map<string, number>();
    for (const h of hits) byRule.set(h.rule, (byRule.get(h.rule) ?? 0) + 1);
    console.log(
      `\nleak-scan: ${files.length} files, ${hits.length} hit(s)` +
        (byRule.size ? ` (${[...byRule].map(([r, n]) => `${r} ${n}`).join(", ")})` : "") +
        (external.length ? `; external: ${external.map((e) => `${e.name} exit ${e.exitCode}`).join(", ")}` : ""),
    );
  }
  const failed = hits.length > 0 || external.some((e) => e.exitCode !== 0);
  process.exit(failed ? 1 : 0);
}

main();
