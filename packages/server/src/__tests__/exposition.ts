// A strict reader of the Prometheus text exposition format (0.0.4), for tests: throws on any line a Prometheus
// server would refuse, and checks histogram invariants (cumulative buckets, +Inf bucket equal to _count).

export interface Sample {
  name: string;
  labels: Record<string, string>;
  value: number;
}
export interface Family {
  name: string;
  type: string;
  help: string;
  samples: Sample[];
}

const NAME = "[a-zA-Z_:][a-zA-Z0-9_:]*";
const LABEL = `[a-zA-Z_][a-zA-Z0-9_]*="(?:\\\\.|[^"\\\\])*"`;
const SAMPLE_RE = new RegExp(`^(${NAME})(\\{(?:${LABEL})(?:,${LABEL})*\\}|\\{\\})? (-?(?:[0-9]+(?:\\.[0-9]+)?(?:e[+-]?[0-9]+)?|\\+Inf|-Inf|NaN))$`);

function labelsOf(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!text) return out;
  const re = new RegExp(`([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\\\.|[^"\\\\])*)"`, "g");
  for (const m of text.matchAll(re)) {
    if (m[1] in out) throw new Error(`duplicate label ${m[1]} in ${text}`);
    out[m[1]] = m[2].replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return out;
}

export function parseExposition(text: string): Map<string, Family> {
  if (!text.endsWith("\n")) throw new Error("exposition must end with a newline");
  const fams = new Map<string, Family>();
  let cur: Family | null = null;
  const seen = new Set<string>();
  for (const line of text.slice(0, -1).split("\n")) {
    if (line.startsWith("# HELP ")) {
      const parts = line.split(" ");
      const n = parts[2];
      if (!new RegExp(`^${NAME}$`).test(n)) throw new Error(`bad metric name ${n}`);
      if (fams.has(n)) throw new Error(`HELP for ${n} twice`);
      cur = { name: n, type: "untyped", help: parts.slice(3).join(" "), samples: [] };
      fams.set(n, cur);
      continue;
    }
    if (line.startsWith("# TYPE ")) {
      const [, , n, type] = line.split(" ");
      if (!["counter", "gauge", "histogram", "summary", "untyped"].includes(type)) throw new Error(`bad type ${type}`);
      if (!cur || cur.name !== n) throw new Error(`TYPE ${n} without HELP right before it`);
      if (cur.samples.length) throw new Error(`TYPE ${n} after its samples`);
      cur.type = type;
      continue;
    }
    if (line.startsWith("#") || line === "") throw new Error(`unexpected line ${JSON.stringify(line)}`);
    const m = SAMPLE_RE.exec(line);
    if (!m) throw new Error(`bad sample line ${JSON.stringify(line)}`);
    const name = m[1];
    if (!cur) throw new Error(`sample ${name} before any family`);
    const base = cur.type === "histogram" ? name.replace(/_(bucket|sum|count)$/, "") : name;
    if (base !== cur.name) throw new Error(`sample ${name} inside family ${cur.name}`);
    if (cur.type === "counter" && !name.endsWith("_total")) throw new Error(`counter ${name} must end in _total`);
    const key = line.slice(0, line.lastIndexOf(" "));
    if (seen.has(key)) throw new Error(`duplicate series ${key}`);
    seen.add(key);
    const value = m[3] === "+Inf" ? Infinity : m[3] === "-Inf" ? -Infinity : Number(m[3]);
    if (cur.type === "counter" && !(value >= 0)) throw new Error(`counter ${name} is negative`);
    cur.samples.push({ name, labels: labelsOf(m[2]?.slice(1, -1)), value });
  }
  for (const f of fams.values()) if (f.type === "histogram") checkHistogram(f);
  return fams;
}

function checkHistogram(f: Family) {
  const groups = new Map<string, { buckets: Array<[number, number]>; count?: number; sum?: number }>();
  for (const s of f.samples) {
    const { le, ...rest } = s.labels;
    const k = JSON.stringify(Object.entries(rest).sort());
    const g = groups.get(k) ?? { buckets: [] };
    groups.set(k, g);
    if (s.name.endsWith("_bucket")) {
      if (le === undefined) throw new Error(`${s.name} without le`);
      g.buckets.push([le === "+Inf" ? Infinity : Number(le), s.value]);
    } else if (s.name.endsWith("_count")) g.count = s.value;
    else if (s.name.endsWith("_sum")) g.sum = s.value;
  }
  for (const [k, g] of groups) {
    const inf = g.buckets.find(([le]) => le === Infinity);
    if (!inf) throw new Error(`${f.name}${k}: no +Inf bucket`);
    if (g.count === undefined || g.sum === undefined) throw new Error(`${f.name}${k}: missing _count or _sum`);
    if (inf[1] !== g.count) throw new Error(`${f.name}${k}: +Inf bucket ${inf[1]} != count ${g.count}`);
    for (let i = 1; i < g.buckets.length; i++) {
      if (!(g.buckets[i][0] > g.buckets[i - 1][0])) throw new Error(`${f.name}${k}: buckets out of order`);
      if (g.buckets[i][1] < g.buckets[i - 1][1]) throw new Error(`${f.name}${k}: buckets not cumulative`);
    }
  }
}

/** Sum of every sample of `name` whose labels include `match`. */
export function value(fams: Map<string, Family>, name: string, match: Record<string, string> = {}): number {
  const base = name.replace(/_(bucket|sum|count)$/, "");
  const f = fams.get(name) ?? fams.get(base);
  if (!f) return 0;
  return f.samples.filter((s) => s.name === name && Object.entries(match).every(([k, v]) => s.labels[k] === v)).reduce((a, s) => a + s.value, 0);
}
