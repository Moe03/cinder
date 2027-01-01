// Synthetic data generators for the backfill tests. Every value is made up.

import type { Firestore } from "firebase-admin/firestore";
import { FieldValue, GeoPoint, Timestamp } from "firebase-admin/firestore";

export function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
}

// Firestore keeps microseconds; the export stores microseconds, so test timestamps are microsecond aligned.
export function microTs(rand: () => number): Timestamp {
  const s = 1500000000 + Math.floor(rand() * 400000000);
  const us = Math.floor(rand() * 1e6);
  return new Timestamp(s, us * 1000);
}

const WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "مرحبا", "日本語", "émoji 😀", "zürich", "ok"];

/** A document exercising every Firestore value type. */
export function richDoc(db: Firestore, rand: () => number, i: number): Record<string, unknown> {
  const w = () => WORDS[Math.floor(rand() * WORDS.length)];
  return {
    i,
    str: `${w()} ${w()} ${i}`,
    int: Math.floor(rand() * 1e9) - 5e8,
    bigInt: Number.MAX_SAFE_INTEGER - i,
    int64: 2n ** 53n + BigInt(i),
    maxInt64: i % 2 ? 2n ** 63n - 1n : -(2n ** 63n),
    dbl53: 2 ** 53 + 2 * i,
    negInt: -Math.floor(rand() * 1e15),
    dbl: rand() * 1000 - 500,
    tiny: 5e-324,
    bool: rand() > 0.5,
    nul: null,
    nan: NaN,
    inf: Infinity,
    ninf: -Infinity,
    ts: microTs(rand),
    oldTs: new Timestamp(-2208988800, 0), // 1900-01-01
    geo: new GeoPoint(rand() * 180 - 90, rand() * 360 - 180),
    ref: db.doc(`agents/a${i % 7}/convos/c${i}`),
    numRef: db.doc(`odd/__id${i + 1}__`),
    bytes: Buffer.from(Array.from({ length: 1 + (i % 40) }, () => Math.floor(rand() * 256))),
    arr: [1, "two", 3.5, true, null, microTs(rand), { m: i, nested: { deep: [w(), w()] } }, new GeoPoint(1, 2), db.doc("x/y")],
    emptyArr: [],
    emptyMap: {},
    map: { a: { b: { c: { d: w(), e: [microTs(rand)] } } }, "dotted.key": 1, "spaced key": "v", "ü": "unicode key" },
    vec: FieldValue.vector([rand(), rand(), rand()]),
    escapes: "tab\there\nnewline \\ backslash \"quote\" \r cr",
  };
}

/** Seeds a varied tree: top-level collections, subcollections, unicode ids and large documents. */
export async function seedRich(db: Firestore, n: number, seed = 1): Promise<string[]> {
  const rand = rng(seed);
  const paths: string[] = [];
  const bw = db.bulkWriter();
  const set = (path: string, data: Record<string, unknown>) => {
    paths.push(path);
    bw.set(db.doc(path), data).catch((e) => {
      throw e;
    });
  };
  for (let i = 0; i < n; i++) {
    const agent = `a${i % 7}`;
    set(`agents/${agent}`, { name: `agent ${agent}`, createdAt: microTs(rand) });
    set(`agents/${agent}/convos/c${i}`, richDoc(db, rand, i));
    if (i % 3 === 0) set(`agents/${agent}/convos/c${i}/messages/m${i}`, { text: `message ${i}`, at: microTs(rand), parts: [{ t: "x" }] });
    if (i % 5 === 0) set(`notifications/n${i}`, { kind: "info", createdAt: microTs(rand), read: false });
  }
  // unicode and awkward ids (COPY escaping: tab, newline, backslash)
  const odd = ["émoji 😀 id", "日本語", "with space", "tab\tid", "new\nline", "back\\slash", "a.b", "__id7__", "__id-7__", "__id9223372036854775807__", "\u0001first", "__notreserved", "x".repeat(700)];
  for (const id of odd) set(`odd/${id}`, { id, ts: microTs(rand) });
  // a doc only reachable through a subcollection of a missing parent
  set(`ghosts/missing-parent/children/kid`, { ok: true });
  // large documents (record split across LevelDB blocks: FIRST/MIDDLE/LAST)
  for (let k = 0; k < 3; k++) set(`large/l${k}`, { blob: "y".repeat(300_000 + k * 100_000), arr: Array.from({ length: 2000 }, (_, j) => `item-${j}`), k });
  await bw.close();
  return paths;
}

/** Realistic small conversation documents for the throughput benchmark (~1 KiB each). */
export function benchDoc(rand: () => number, i: number): Record<string, unknown> {
  return {
    agentId: `agent-${i % 50}`,
    userId: `user-${Math.floor(rand() * 1e6)}`,
    status: rand() > 0.5 ? "open" : "closed",
    createdAt: microTs(rand),
    updatedAt: microTs(rand),
    channel: ["web", "whatsapp", "sms", "voice"][i % 4],
    turns: Math.floor(rand() * 40),
    summary: "Synthetic conversation summary text used only for the backfill benchmark. ".repeat(6),
    tags: ["lead", "support", "billing"].slice(0, 1 + (i % 3)),
    meta: { source: "bench", score: rand(), geo: new GeoPoint(rand() * 90, rand() * 90), flags: { a: true, b: false } },
  };
}
