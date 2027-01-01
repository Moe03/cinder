// Data bundles: Firestore.bundle().add(...).build() must produce the same elements as firebase-admin.
// Read times, create/update times and byte counts differ between runs and are masked; map keys are sorted
// (Postgres does not keep the order the fields were written in).
import type { Scenario } from "../lib/types";

const TIME_KEYS = new Set(["readTime", "createTime", "updateTime"]);

function normalize(v: any, key = ""): any {
  if (Array.isArray(v)) return v.map((x) => normalize(x));
  if (v && typeof v === "object") {
    if (TIME_KEYS.has(key)) return "<time>";
    const out: Record<string, unknown> = {};
    const keys = Object.keys(v);
    if (key === "fields") keys.sort();
    for (const k of keys) {
      if (k === "totalBytes") out[k] = "<bytes>";
      else out[k] = normalize(v[k], k);
    }
    return out;
  }
  if (typeof v === "string") return v.replace(/^projects\/[^/]+\/databases\/[^/]+\/documents/, "<root>");
  return v;
}

/** Split the length-prefixed elements; check every prefix is the element's UTF-8 byte length. */
function elements(buf: Uint8Array): unknown[] {
  const dec = new TextDecoder();
  const out: unknown[] = [];
  let i = 0;
  while (i < buf.length) {
    let j = i;
    while (buf[j] !== 0x7b) j++;
    const len = Number(dec.decode(buf.subarray(i, j)));
    const json = JSON.parse(dec.decode(buf.subarray(j, j + len)));
    out.push(normalize(json));
    i = j + len;
  }
  return out;
}

export const scenarios: Scenario[] = [
  {
    id: "bundle_build",
    group: "bundles",
    async run({ db, fs, col, id, attempt }) {
      const c = col();
      const F = fs as any;
      await Promise.all([
        c.doc("a").set({
          n: 1,
          s: "x",
          t: F.Timestamp.fromMillis(1500),
          t0: F.Timestamp.fromMillis(0),
          arr: [1, 2.5, "z"],
          empty: [],
          m: { z: null, b: true, deep: { x: 1 } },
          em: {},
          g: new F.GeoPoint(1, 2),
          r: db.doc("x/y"),
          by: Buffer.from("hi"),
          v: F.FieldValue.vector([1, 2]),
          nan: NaN,
          inf: -Infinity,
          neg: -3,
        }),
        c.doc("b").set({ n: 2, s: "y" }),
        c.doc("c").set({}),
        c.doc("a").collection(id("sub")).doc("s1").set({ n: 3 }),
      ]);
      const build = async () => {
        const q1 = await c.where("n", ">=", 1).orderBy("n", "desc").limit(5).get();
        const q2 = await c.orderBy("n").limitToLast(1).get();
        const q3 = await c.where(F.Filter.or(F.Filter.where("n", "==", 1), F.Filter.where("s", "==", null))).orderBy("n").startAfter(0).endAt(9).get();
        const q4 = await c.where("nan", "==", NaN).where("s", "!=", null).select("n").get();
        const q5 = await (db as any).collectionGroup(id("sub")).where("n", "in", [3, 4]).orderBy("n").startAt(3).endBefore(9).get();
        const q6 = await c.doc("a").collection(id("sub")).offset(0).get();
        const missing = await c.doc("nope").get();
        const a = await c.doc("a").get();
        const buf = (db as any).bundle("my-bundle").add("q1", q1).add("q2", q2).add("q3", q3).add("q4", q4).add("q5", q5).add("q6", q6).add(missing).add(a).build();
        return elements(new Uint8Array(buf));
      };
      await attempt("bundle elements", build);
      await attempt("empty bundle", async () => elements(new Uint8Array((db as any).bundle("empty").build())));
      await attempt("duplicate query name", async () => {
        const q = await c.get();
        (db as any).bundle("dup").add("q", q).add("q", q);
      });
      await attempt("bad add", async () => (db as any).bundle("bad").add("q"));
    },
  },
];
