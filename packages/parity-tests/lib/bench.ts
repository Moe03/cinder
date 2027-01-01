// Per-operation latency for one backend. Same ops, same data shape, run sequentially so the
// numbers are comparable. Note: the emulator is an in-memory JVM process, so its numbers are a
// local baseline, not production Firestore latency.

import type { Backend } from "./backends";

export interface OpStats {
  n: number;
  errors: number;
  p50: number;
  p95: number;
  mean: number;
  min: number;
  max: number;
}

export function stats(samples: number[], errors = 0): OpStats {
  const s = [...samples].sort((a, b) => a - b);
  const pick = (p: number) => (s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] : NaN);
  const r = (x: number) => Math.round(x * 100) / 100;
  return {
    n: s.length,
    errors,
    p50: r(pick(50)),
    p95: r(pick(95)),
    mean: r(s.reduce((a, b) => a + b, 0) / (s.length || 1)),
    min: r(s[0] ?? NaN),
    max: r(s[s.length - 1] ?? NaN),
  };
}

export async function bench(backend: Backend, iterations: number): Promise<Record<string, OpStats>> {
  const { db, fs } = backend;
  const c = db.collection("bench");
  // Seed: 200 docs.
  for (let start = 0; start < 200; start += 100) {
    const b = db.batch();
    for (let i = start; i < start + 100; i++) {
      b.set(c.doc(`d${String(i).padStart(4, "0")}`), {
        i,
        group: `g${i % 10}`,
        tags: [`t${i % 7}`, `t${i % 5}`],
        score: (i * 37) % 101,
        nested: { a: i, b: `s${i}` },
        text: "lorem ipsum ".repeat(20),
      });
    }
    await b.commit();
  }
  for (let i = 0; i < 20; i++) await c.doc(`d${String(i).padStart(4, "0")}`).collection("bench_sub").doc("x").set({ i });

  const ops: Record<string, (i: number) => Promise<unknown>> = {
    "doc.get": (i) => c.doc(`d${String(i % 200).padStart(4, "0")}`).get(),
    "doc.get (missing)": (i) => c.doc(`missing${i}`).get(),
    "doc.set": (i) => c.doc(`w${i}`).set({ i, at: "x", nested: { a: i } }),
    "doc.set merge": (i) => c.doc(`w${i}`).set({ extra: i }, { merge: true }),
    "doc.update": (i) => c.doc(`w${i}`).update({ i: i + 1, "nested.b": "y" }),
    "doc.update increment": (i) => c.doc(`w${i}`).update({ n: fs.FieldValue.increment(1) }),
    "doc.create": (i) => c.doc(`cr${i}`).create({ i }),
    "doc.delete": (i) => c.doc(`cr${i}`).delete(),
    "coll.add": (i) => c.add({ i, added: true }),
    "query where ==": (i) => c.where("group", "==", `g${i % 10}`).get(),
    "query where == limit 5": (i) => c.where("group", "==", `g${i % 10}`).limit(5).get(),
    "query range + orderBy + limit 10": (i) => c.where("score", ">", i % 50).orderBy("score").limit(10).get(),
    "query array-contains": (i) => c.where("tags", "array-contains", `t${i % 7}`).get(),
    "query in": (i) => c.where("group", "in", [`g${i % 10}`, `g${(i + 1) % 10}`]).get(),
    "query orderBy desc limit 20": () => c.orderBy("i", "desc").limit(20).get(),
    "query startAfter page": (i) => c.orderBy("i").startAfter(i % 150).limit(20).get(),
    "query select": () => c.select("i", "group").limit(50).get(),
    "query count": (i) => c.where("group", "==", `g${i % 10}`).count().get(),
    "collectionGroup query": () => db.collectionGroup("bench_sub").where("i", ">=", 5).get(),
    "getAll 10": (i) =>
      db.getAll(...Array.from({ length: 10 }, (_, k) => c.doc(`d${String((i + k * 13) % 200).padStart(4, "0")}`))),
    "batch 10 sets": (i) => {
      const b = db.batch();
      for (let k = 0; k < 10; k++) b.set(c.doc(`b${i}_${k}`), { k });
      return b.commit();
    },
    "transaction read-modify-write": (i) =>
      db.runTransaction(async (tx) => {
        const ref = c.doc(`tx${i % 5}`);
        const s = await tx.get(ref);
        tx.set(ref, { n: ((s.exists ? s.get("n") : 0) as number) + 1 });
      }),
  };

  const out: Record<string, OpStats> = {};
  for (const [name, fn] of Object.entries(ops)) {
    const samples: number[] = [];
    let errors = 0;
    for (let i = -2; i < iterations; i++) {
      const t0 = performance.now();
      try {
        await fn(Math.max(i, 0) + (i < 0 ? 1000 + i : 0));
        if (i >= 0) samples.push(performance.now() - t0);
      } catch {
        if (i >= 0) errors++;
      }
    }
    out[name] = stats(samples, errors);
  }
  return out;
}
