// Open-loop rate driver: starts `rate` calls per second whatever the server's latency, so a slow server shows up
// as rising latency and in-flight drops instead of the client quietly backing off (closed-loop benchmarks hide
// overload). Calls are spread over ~20 ms ticks; a call that would exceed `maxInflight` is counted as dropped.

import type { Metrics } from "./stats";

export interface RateOptions {
  /** Calls per second. 0 or less: returns at once. */
  rate: number;
  /** Most calls in flight at once; extra starts are dropped and counted under `_dropped`. */
  maxInflight: number;
  /** Stops starting new calls when this returns true. */
  until: () => boolean;
  /** Where dropped starts are counted. */
  metrics: Metrics;
  /** Label for the drop counter, e.g. "write". */
  label: string;
}

export function runAtRate(opts: RateOptions, fn: () => Promise<void>): Promise<void> {
  if (opts.rate <= 0) return Promise.resolve();
  let inflight = 0;
  let carry = 0;
  let last = performance.now();
  const pending = new Set<Promise<void>>();
  return new Promise<void>((resolve) => {
    const t = setInterval(() => {
      if (opts.until()) {
        clearInterval(t);
        Promise.allSettled([...pending]).then(() => resolve());
        return;
      }
      // By elapsed time, not per tick: timers fire late on a busy event loop and must not lower the rate.
      const now = performance.now();
      carry += (opts.rate * (now - last)) / 1000;
      last = now;
      while (carry >= 1) {
        carry--;
        if (inflight >= opts.maxInflight) {
          opts.metrics.h("_dropped").fail(`${opts.label}: client in-flight cap`);
          continue;
        }
        inflight++;
        const p = fn().finally(() => {
          inflight--;
          pending.delete(p);
        });
        pending.add(p);
      }
    }, 20);
  });
}
