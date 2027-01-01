// A small Prometheus registry: counters, gauges and histograms with labels, rendered in the text exposition format
// (version 0.0.4) that every Prometheus-compatible scraper reads. No dependencies.
//
//   const m = new Metrics();
//   const reqs = m.counter("cinder_rest_requests_total", "REST requests.", ["route", "code"]);
//   reqs.inc({ route: "/commit", code: "200" });
//   m.onCollect(async () => gauge.set(await readSomething()));   // refreshed on every scrape
//   res.end(await m.render());
//
// Names follow the Prometheus conventions (promtool check metrics): counters end in _total, durations are seconds,
// sizes are bytes, label names are snake_case.

export type Labels = Record<string, string | number>;

type MetricType = "counter" | "gauge" | "histogram";

const NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/** Default latency buckets, in seconds: 1 ms to 10 s. */
export const DEFAULT_BUCKETS = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

function escapeLabel(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function escapeHelp(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}

function formatValue(v: number): string {
  if (Number.isNaN(v)) return "NaN";
  if (v === Infinity) return "+Inf";
  if (v === -Infinity) return "-Inf";
  return String(v);
}

abstract class Metric {
  protected readonly series = new Map<string, { labels: Labels; value: any }>();

  constructor(
    readonly name: string,
    readonly help: string,
    readonly type: MetricType,
    readonly labelNames: readonly string[]
  ) {
    if (!NAME_RE.test(name)) throw new Error(`metrics: bad metric name ${name}`);
    for (const l of labelNames) if (!LABEL_RE.test(l) || l.startsWith("__") || l === "le") throw new Error(`metrics: bad label name ${l}`);
  }

  protected key(labels: Labels = {}): string {
    for (const k of Object.keys(labels)) if (!this.labelNames.includes(k)) throw new Error(`metrics: ${this.name} has no label ${k}`);
    return this.labelNames.map((l) => String(labels[l] ?? "")).join("\u0000");
  }

  protected labelText(labels: Labels, extra?: [string, string]): string {
    const parts = this.labelNames.map((l) => `${l}="${escapeLabel(String(labels[l] ?? ""))}"`);
    if (extra) parts.push(`${extra[0]}="${escapeLabel(extra[1])}"`);
    return parts.length ? `{${parts.join(",")}}` : "";
  }

  /** Forget every series (for gauges rebuilt on each scrape). */
  reset(): void {
    this.series.clear();
  }

  abstract lines(): string[];

  render(): string {
    const body = this.lines();
    return `# HELP ${this.name} ${escapeHelp(this.help)}\n# TYPE ${this.name} ${this.type}\n${body.length ? body.join("\n") + "\n" : ""}`;
  }
}

export class Counter extends Metric {
  constructor(name: string, help: string, labelNames: readonly string[] = []) {
    super(name, help, "counter", labelNames);
    if (!name.endsWith("_total")) throw new Error(`metrics: counter ${name} must end in _total`);
  }

  inc(labels: Labels = {}, by = 1): void {
    if (!(by >= 0)) throw new Error(`metrics: ${this.name} can only go up`);
    const k = this.key(labels);
    const s = this.series.get(k);
    if (s) s.value += by;
    else this.series.set(k, { labels: { ...labels }, value: by });
  }

  /** Sets the running total from a source that already counts (a stats object). Never goes down. */
  setTotal(labels: Labels, total: number): void {
    const k = this.key(labels);
    const s = this.series.get(k);
    if (s) s.value = Math.max(s.value, total);
    else this.series.set(k, { labels: { ...labels }, value: total });
  }

  get(labels: Labels = {}): number {
    return this.series.get(this.key(labels))?.value ?? 0;
  }

  lines(): string[] {
    return [...this.series.values()].map((s) => `${this.name}${this.labelText(s.labels)} ${formatValue(s.value)}`);
  }
}

export class Gauge extends Metric {
  constructor(name: string, help: string, labelNames: readonly string[] = []) {
    super(name, help, "gauge", labelNames);
  }

  set(labels: Labels, value: number): void;
  set(value: number): void;
  set(a: Labels | number, b?: number): void {
    const [labels, value] = typeof a === "number" ? [{}, a] : [a, b!];
    this.series.set(this.key(labels), { labels: { ...labels }, value });
  }

  inc(labels: Labels = {}, by = 1): void {
    const k = this.key(labels);
    const s = this.series.get(k);
    if (s) s.value += by;
    else this.series.set(k, { labels: { ...labels }, value: by });
  }

  dec(labels: Labels = {}, by = 1): void {
    this.inc(labels, -by);
  }

  get(labels: Labels = {}): number {
    return this.series.get(this.key(labels))?.value ?? 0;
  }

  lines(): string[] {
    return [...this.series.values()].map((s) => `${this.name}${this.labelText(s.labels)} ${formatValue(s.value)}`);
  }
}

interface HistogramValue {
  buckets: number[];
  sum: number;
  count: number;
}

export class Histogram extends Metric {
  readonly buckets: readonly number[];

  constructor(name: string, help: string, labelNames: readonly string[] = [], buckets: readonly number[] = DEFAULT_BUCKETS) {
    super(name, help, "histogram", labelNames);
    const sorted = [...buckets].sort((a, b) => a - b);
    if (!sorted.length || sorted.some((b, i) => !Number.isFinite(b) || (i && b === sorted[i - 1]))) throw new Error(`metrics: bad buckets for ${name}`);
    this.buckets = sorted;
  }

  observe(labels: Labels, value: number): void {
    const k = this.key(labels);
    let s = this.series.get(k);
    if (!s) {
      s = { labels: { ...labels }, value: { buckets: new Array(this.buckets.length).fill(0), sum: 0, count: 0 } as HistogramValue };
      this.series.set(k, s);
    }
    const h = s.value as HistogramValue;
    for (let i = 0; i < this.buckets.length; i++) if (value <= this.buckets[i]) h.buckets[i]++;
    h.sum += value;
    h.count++;
  }

  /** Count of observations so far (for tests and summaries). */
  count(labels: Labels = {}): number {
    return (this.series.get(this.key(labels))?.value as HistogramValue | undefined)?.count ?? 0;
  }

  lines(): string[] {
    const out: string[] = [];
    for (const s of this.series.values()) {
      const h = s.value as HistogramValue;
      for (let i = 0; i < this.buckets.length; i++) out.push(`${this.name}_bucket${this.labelText(s.labels, ["le", formatValue(this.buckets[i])])} ${h.buckets[i]}`);
      out.push(`${this.name}_bucket${this.labelText(s.labels, ["le", "+Inf"])} ${h.count}`);
      out.push(`${this.name}_sum${this.labelText(s.labels)} ${formatValue(h.sum)}`);
      out.push(`${this.name}_count${this.labelText(s.labels)} ${h.count}`);
    }
    return out;
  }
}

export class Metrics {
  private readonly metrics = new Map<string, Metric>();
  private readonly collectors: Array<() => void | Promise<void>> = [];

  private add<T extends Metric>(m: T): T {
    const existing = this.metrics.get(m.name);
    if (existing) {
      if (existing.type !== m.type) throw new Error(`metrics: ${m.name} is already a ${existing.type}`);
      return existing as T;
    }
    this.metrics.set(m.name, m);
    return m;
  }

  counter(name: string, help: string, labelNames: readonly string[] = []): Counter {
    return this.add(new Counter(name, help, labelNames));
  }

  gauge(name: string, help: string, labelNames: readonly string[] = []): Gauge {
    return this.add(new Gauge(name, help, labelNames));
  }

  histogram(name: string, help: string, labelNames: readonly string[] = [], buckets?: readonly number[]): Histogram {
    return this.add(new Histogram(name, help, labelNames, buckets));
  }

  get(name: string): Metric | undefined {
    return this.metrics.get(name);
  }

  /** Runs before every render, to refresh gauges from their sources. A failing collector is skipped, not fatal. */
  onCollect(fn: () => void | Promise<void>): void {
    this.collectors.push(fn);
  }

  async render(): Promise<string> {
    await Promise.allSettled(this.collectors.map(async (fn) => fn()));
    return [...this.metrics.values()].map((m) => m.render()).join("");
  }
}

export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";
