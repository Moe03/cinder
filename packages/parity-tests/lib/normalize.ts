// Turn SDK objects (snapshots, refs, timestamps, errors) into plain JSON so results from the
// emulator and from docstore can be compared structurally.
//
// Rules:
// - Timestamps within 1 hour of now are server-generated (scenarios only write fixed past dates),
//   so they become "<recent-ts>" (presence only). Other timestamps keep seconds + nanoseconds.
// - createTime / updateTime / readTime / writeTime become presence flags.
// - Map keys are sorted (Firestore map order is not significant). Arrays keep their order.
// - Errors become { error: "<firestore code>" }.

const GRPC_CODES: Record<number, string> = {
  0: "ok",
  1: "cancelled",
  2: "unknown",
  3: "invalid-argument",
  4: "deadline-exceeded",
  5: "not-found",
  6: "already-exists",
  7: "permission-denied",
  8: "resource-exhausted",
  9: "failed-precondition",
  10: "aborted",
  11: "out-of-range",
  12: "unimplemented",
  13: "internal",
  14: "unavailable",
  15: "data-loss",
  16: "unauthenticated",
};

const KNOWN = new Set(Object.values(GRPC_CODES));

/**
 * Map any thrown value to a comparable code.
 * - gRPC numeric codes and Firestore string codes map to the Firestore code ("not-found", ...).
 * - Errors without a code are firebase-admin's client-side validation errors (plain Error, no
 *   code); they become "client-error(no code)". Callers that branch on err.code see undefined,
 *   so a backend that attaches a code to the same case is a real difference.
 * - Any other string code (thrown by the scenario itself) is kept as "code:<value>".
 */
export function errorCode(err: unknown): string {
  const e = err as { code?: unknown; message?: unknown } | null;
  const code = e?.code;
  if (typeof code === "number") return GRPC_CODES[code] ?? `grpc:${code}`;
  if (typeof code === "string") {
    const c = code.replace(/^firestore\//, "").replace(/_/g, "-").toLowerCase();
    if (KNOWN.has(c)) return c;
    return `code:${code}`;
  }
  return "client-error(no code)";
}

export function errorMessage(err: unknown): string {
  const e = err as { message?: unknown } | null;
  return String(e?.message ?? err).slice(0, 300);
}

const RECENT_WINDOW_S = 3600;

function isTimestamp(v: any): boolean {
  return (
    v &&
    typeof v === "object" &&
    typeof v.toMillis === "function" &&
    typeof v.seconds === "number" &&
    typeof v.nanoseconds === "number"
  );
}

function tsValue(v: any): unknown {
  const now = Date.now() / 1000;
  if (Math.abs(v.seconds - now) < RECENT_WINDOW_S) return "<recent-ts>";
  return { __ts: [v.seconds, v.nanoseconds] };
}

function isDocRef(v: any): boolean {
  return (
    v &&
    typeof v === "object" &&
    typeof v.path === "string" &&
    typeof v.id === "string" &&
    typeof v.collection === "function" &&
    typeof v.get === "function"
  );
}

function isCollRef(v: any): boolean {
  return (
    v &&
    typeof v === "object" &&
    typeof v.path === "string" &&
    typeof v.id === "string" &&
    typeof v.doc === "function" &&
    typeof v.add === "function"
  );
}

function isDocSnap(v: any): boolean {
  return (
    v &&
    typeof v === "object" &&
    typeof v.exists === "boolean" &&
    typeof v.data === "function" &&
    v.ref &&
    typeof v.ref.path === "string"
  );
}

function isQuerySnap(v: any): boolean {
  return v && typeof v === "object" && Array.isArray(v.docs) && typeof v.size === "number";
}

function isAggSnap(v: any): boolean {
  return v && typeof v === "object" && typeof v.data === "function" && v.query && !isDocSnap(v);
}

function isGeo(v: any): boolean {
  return (
    v &&
    typeof v === "object" &&
    typeof v.latitude === "number" &&
    typeof v.longitude === "number" &&
    typeof v.isEqual === "function"
  );
}

function isVector(v: any): boolean {
  return v && typeof v === "object" && typeof v.toArray === "function" && typeof v.isEqual === "function";
}

function isWriteResult(v: any): boolean {
  return v && typeof v === "object" && "writeTime" in v && typeof v.isEqual === "function" && !isDocSnap(v);
}

export function docSnap(s: any): unknown {
  const out: Record<string, unknown> = {
    path: s.ref.path,
    id: s.id,
    exists: s.exists,
  };
  if (s.exists) {
    out.data = normalize(s.data());
    out.createTime = s.createTime ? "<present>" : "<absent>";
    out.updateTime = s.updateTime ? "<present>" : "<absent>";
  } else {
    out.data = s.data() === undefined ? "<undefined>" : normalize(s.data());
  }
  return out;
}

export function querySnap(s: any): unknown {
  return {
    size: s.size,
    empty: s.empty,
    docs: s.docs.map((d: any) => docSnap(d)),
  };
}

export function normalize(v: unknown, depth = 0): unknown {
  if (depth > 60) return "<too-deep>";
  if (v === undefined) return "<undefined>";
  if (v === null) return null;
  if (typeof v === "number") {
    if (Number.isNaN(v)) return "<NaN>";
    if (v === Infinity) return "<Infinity>";
    if (v === -Infinity) return "<-Infinity>";
    if (Object.is(v, -0)) return 0;
    return v;
  }
  if (typeof v === "bigint") return `<bigint:${v}>`;
  if (typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "function") return "<function>";
  if (v instanceof Error) return { error: errorCode(v) };
  const a = v as any;
  if (isTimestamp(a)) return tsValue(a);
  if (a instanceof Date) return { __date: a.toISOString() };
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(a)) return { __bytes: a.toString("base64") };
  if (a instanceof Uint8Array) return { __bytes: Buffer.from(a).toString("base64") };
  if (isDocSnap(a)) return docSnap(a);
  if (isQuerySnap(a)) return querySnap(a);
  if (isDocRef(a)) return { __ref: a.path };
  if (isCollRef(a)) return { __col: a.path };
  if (isGeo(a)) return { __geo: [a.latitude, a.longitude] };
  if (isVector(a)) return { __vec: a.toArray() };
  if (isWriteResult(a)) return { writeResult: a.writeTime ? "<present>" : "<absent>" };
  if (isAggSnap(a)) return { aggregate: normalize(a.data(), depth + 1) };
  if (Array.isArray(a)) return a.map((x) => normalize(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(a).sort()) out[k] = normalize(a[k], depth + 1);
  return out;
}

/** Stable JSON (keys already sorted by normalize). */
export function stable(v: unknown): string {
  return JSON.stringify(v);
}
