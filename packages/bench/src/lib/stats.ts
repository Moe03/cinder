// Latency histograms and summaries shared by the load tester and the micro-benchmarks.

export interface Summary {
  ok: number;
  err: number;
  errRate: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
  errs: Record<string, number>;
}

/** Collects latency samples (milliseconds) and error reasons for one operation. */
export class Hist {
  private v: number[] = [];
  ok = 0;
  err = 0;
  errs: Record<string, number> = {};

  add(ms: number): void {
    if (!Number.isFinite(ms)) return;
    this.v.push(ms);
    this.ok++;
  }

  fail(why: string): void {
    this.err++;
    this.errs[why] = (this.errs[why] ?? 0) + 1;
  }

  get samples(): readonly number[] {
    return this.v;
  }

  static pct(sorted: readonly number[], p: number): number | null {
    return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : null;
  }

  summary(): Summary {
    const a = [...this.v].sort((x, y) => x - y);
    const r = (x: number | null) => (x == null ? null : Math.round(x * 100) / 100);
    const total = this.ok + this.err;
    return {
      ok: this.ok,
      err: this.err,
      errRate: total ? +(this.err / total).toFixed(5) : 0,
      p50: r(Hist.pct(a, 50)),
      p95: r(Hist.pct(a, 95)),
      p99: r(Hist.pct(a, 99)),
      max: r(a[a.length - 1] ?? null),
      errs: this.errs,
    };
  }
}

/** A named set of histograms. */
export class Metrics {
  readonly hists: Record<string, Hist> = {};

  h(key: string): Hist {
    return (this.hists[key] ??= new Hist());
  }

  async timed(key: string, fn: () => Promise<void>): Promise<void> {
    const t = performance.now();
    try {
      await fn();
      this.h(key).add(performance.now() - t);
    } catch (e: any) {
      this.h(key).fail(String(e?.message ?? e).slice(0, 200));
    }
  }

  summaries(): Record<string, Summary> {
    return Object.fromEntries(
      Object.entries(this.hists)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, v.summary()])
    );
  }
}

/** Wall clock in milliseconds with sub-millisecond precision, comparable across processes on one machine. */
export const wallMs = () => performance.timeOrigin + performance.now();

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
