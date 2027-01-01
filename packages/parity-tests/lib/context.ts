// Builds the Ctx a scenario runs with, and runs one scenario on one backend.

import { errorCode, errorMessage, normalize } from "./normalize";
import type { Backend } from "./backends";
import type { BackendRun, Ctx, Listener, Recorded, Scenario } from "./types";

export type Timings = Record<string, number[]>;

function normDocChange(c: any) {
  return {
    type: c.type,
    id: c.doc.id,
    oldIndex: c.oldIndex,
    newIndex: c.newIndex,
    data: normalize(c.doc.data()),
  };
}

function normEvent(snap: any): unknown {
  if (Array.isArray(snap?.docs)) {
    const changes = typeof snap.docChanges === "function" ? snap.docChanges() : [];
    return {
      kind: "query",
      ids: snap.docs.map((d: any) => d.id),
      size: snap.size,
      changes: changes.map(normDocChange),
    };
  }
  return {
    kind: "doc",
    id: snap.id,
    exists: snap.exists,
    data: snap.exists ? normalize(snap.data()) : "<undefined>",
  };
}

function makeListener(target: any): Listener {
  const queue: unknown[] = [];
  const waiters: ((v: unknown) => void)[] = [];
  let failure: unknown = null;
  const push = (ev: unknown) => {
    const w = waiters.shift();
    if (w) w(ev);
    else queue.push(ev);
  };
  let unsub: () => void = () => {};
  try {
    unsub = target.onSnapshot(
      (snap: any) => push(normEvent(snap)),
      (err: unknown) => {
        failure = err;
        push({ error: errorCode(err) });
      }
    );
  } catch (err) {
    failure = err;
    queue.push({ error: errorCode(err), message: errorMessage(err) });
  }
  return {
    next(timeoutMs = 5000) {
      if (queue.length) return Promise.resolve(queue.shift());
      if (failure) return Promise.resolve({ error: errorCode(failure) });
      return new Promise((resolve) => {
        const t = setTimeout(() => {
          const i = waiters.indexOf(fn);
          if (i >= 0) waiters.splice(i, 1);
          resolve({ timeout: `no snapshot within ${timeoutMs} ms` });
        }, timeoutMs);
        const fn = (v: unknown) => {
          clearTimeout(t);
          resolve(v);
        };
        waiters.push(fn);
      });
    },
    async drain(quietMs = 400) {
      const out: unknown[] = [];
      for (;;) {
        const ev: any = await this.next(quietMs);
        if (ev && typeof ev === "object" && "timeout" in ev) return out;
        out.push(ev);
      }
    },
    stop() {
      try {
        unsub();
      } catch {
        // ignore
      }
    },
  };
}

export async function runScenario(s: Scenario, backend: Backend, timings: Timings): Promise<BackendRun> {
  const records: Recorded = [];
  const listeners: Listener[] = [];
  const prefix = s.id.replace(/[^A-Za-z0-9_]/g, "_");
  const ctx: Ctx = {
    db: backend.db,
    exact: backend.exact,
    fs: backend.fs,
    backend: backend.name,
    col: (suffix?: string) => backend.db.collection(suffix ? `${prefix}_${suffix}` : prefix),
    id: (suffix: string) => `${prefix}_${suffix}`,
    rec: (label, value) => {
      let v: unknown;
      try {
        v = normalize(value);
      } catch (err) {
        v = { normalizeError: errorMessage(err) };
      }
      records.push({ label, value: v });
    },
    attempt: async (label, fn) => {
      try {
        const out = await fn();
        records.push({ label, value: normalize(out) });
        return out;
      } catch (err) {
        records.push({ label, value: { error: errorCode(err) } });
        records.push({ label: `${label} (message, not compared)`, value: errorMessage(err) });
        return undefined;
      }
    },
    listen: (target) => {
      const l = makeListener(target);
      listeners.push(l);
      return l;
    },
    time: async (op, fn) => {
      const t0 = performance.now();
      try {
        return await fn();
      } finally {
        (timings[op] ??= []).push(performance.now() - t0);
      }
    },
  };

  const t0 = performance.now();
  const timeoutMs = s.timeoutMs ?? 30000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      s.run(ctx),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`scenario timed out after ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
    return { ok: true, records, ms: performance.now() - t0 };
  } catch (err) {
    return { ok: false, records, crash: `${errorCode(err)}: ${errorMessage(err)}`, ms: performance.now() - t0 };
  } finally {
    if (timer) clearTimeout(timer);
    for (const l of listeners) l.stop();
  }
}
