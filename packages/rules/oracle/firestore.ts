// A small REST client for the Firestore emulator, used as the oracle for the rules differential suite.
// Values use Cinder's stored (wire) encoding, see @cinderdb/core/values: {__t:"ts"|"ref"|"bytes"|"geo"|"num"}.
// Requests run as the given auth (an unsigned JWT, which the emulator accepts) or as "owner", which bypasses rules.

export type Wire = null | boolean | number | string | Wire[] | { [k: string]: Wire };

export interface OracleAuth {
  uid: string;
  /** Extra token claims (custom claims, email, email_verified, firebase.sign_in_provider, ...). */
  claims?: Record<string, unknown>;
}

export type OracleWrite =
  | { op: "set"; path: string; data: Record<string, Wire>; merge?: true | string[] }
  | { op: "update"; path: string; data: Record<string, Wire> }
  | { op: "create"; path: string; data: Record<string, Wire> }
  | { op: "delete"; path: string };

export interface OracleFilter {
  field?: string;
  op: string;
  value?: Wire;
  filters?: OracleFilter[];
}

export interface OracleQuery {
  /** Collection path ("users", "users/u1/posts"), or for a collection group the parent document path ("" for the root). */
  parent: string;
  collectionId?: string;
  allDescendants?: boolean;
  where?: OracleFilter[];
  orderBy?: { field: string; dir: "asc" | "desc" }[];
  limit?: number;
  offset?: number;
}

export type Verdict = "allow" | "deny";
export interface OracleResult {
  verdict: Verdict | "error";
  status: number;
  message?: string;
}

const SIMPLE = /^[A-Za-z_][A-Za-z_0-9]*$/;

export function restFieldPath(segs: string[]): string {
  return segs.map((s) => (SIMPLE.test(s) ? s : "`" + s.replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`")).join(".");
}

export function splitDotted(p: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "`") q = !q;
    else if (c === "\\" && q) cur += p[++i];
    else if (c === "." && !q) {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  return out;
}

function base64url(s: string): string {
  return Buffer.from(s).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

/** The token payload a Cinder auth layer would hand the policy as claims, and the emulator sees as request.auth.token. */
export function tokenPayload(projectId: string, auth: OracleAuth): Record<string, unknown> {
  return {
    iss: `https://securetoken.google.com/${projectId}`,
    aud: projectId,
    iat: 1700000000,
    exp: 4100000000,
    auth_time: 1700000000,
    firebase: { sign_in_provider: "custom", identities: {} },
    ...(auth.claims ?? {}),
    sub: auth.uid,
    user_id: auth.uid,
  };
}

export function unsignedJwt(payload: Record<string, unknown>): string {
  return `${base64url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${base64url(JSON.stringify(payload))}.`;
}

export class FirestoreOracle {
  readonly root: string;
  constructor(
    readonly host = "127.0.0.1:18680",
    readonly projectId = "demo-rules"
  ) {
    this.root = `projects/${projectId}/databases/(default)/documents`;
  }

  private url(p: string): string {
    return `http://${this.host}/v1/${p}`;
  }

  private headers(auth: OracleAuth | null | "owner"): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (auth === "owner") h.authorization = "Bearer owner";
    else if (auth) h.authorization = `Bearer ${unsignedJwt(tokenPayload(this.projectId, auth))}`;
    return h;
  }

  /** Loads rules; throws with the emulator's compile issues when they do not compile. */
  async setRules(source: string): Promise<void> {
    const r = await fetch(`http://${this.host}/emulator/v1/projects/${this.projectId}:securityRules`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rules: { files: [{ name: "firestore.rules", content: source }] } }),
    });
    const body = await r.text();
    if (!r.ok) throw new Error(`setRules failed (${r.status}): ${body}`);
  }

  async clear(): Promise<void> {
    const r = await fetch(`http://${this.host}/emulator/v1/projects/${this.projectId}/databases/(default)/documents`, { method: "DELETE" });
    if (!r.ok) throw new Error(`clear failed: ${r.status} ${await r.text()}`);
  }

  async seed(docs: Record<string, Record<string, Wire>>): Promise<void> {
    const writes = Object.entries(docs).map(([path, data]) => this.restWrite({ op: "set", path, data }));
    if (!writes.length) return;
    for (let i = 0; i < writes.length; i += 400) {
      const res = await this.rawCommit(writes.slice(i, i + 400), "owner");
      if (res.status !== 200) throw new Error(`seed failed: ${res.status} ${res.message}`);
    }
  }

  async get(path: string, auth: OracleAuth | null): Promise<OracleResult> {
    const r = await fetch(this.url(`${this.root}/${path}`), { headers: this.headers(auth) });
    return classify(r.status, await r.text(), [200, 404]);
  }

  async commit(writes: OracleWrite[], auth: OracleAuth | null): Promise<OracleResult> {
    return this.rawCommit(
      writes.map((w) => this.restWrite(w)),
      auth
    );
  }

  private async rawCommit(writes: unknown[], auth: OracleAuth | null | "owner"): Promise<OracleResult> {
    const r = await fetch(this.url(`projects/${this.projectId}/databases/(default)/documents:commit`), {
      method: "POST",
      headers: this.headers(auth),
      body: JSON.stringify({ writes }),
    });
    return classify(r.status, await r.text(), [200]);
  }

  async query(q: OracleQuery, auth: OracleAuth | null): Promise<OracleResult> {
    let parent: string;
    let collectionId: string;
    if (q.allDescendants || q.collectionId) {
      parent = q.parent ? `${this.root}/${q.parent}` : this.root;
      collectionId = q.collectionId!;
    } else {
      const segs = q.parent.split("/");
      collectionId = segs.pop()!;
      parent = segs.length ? `${this.root}/${segs.join("/")}` : this.root;
    }
    const sq: Record<string, unknown> = { from: [{ collectionId, allDescendants: !!q.allDescendants }] };
    if (q.where?.length) sq.where = q.where.length === 1 ? this.filter(q.where[0]) : { compositeFilter: { op: "AND", filters: q.where.map((f) => this.filter(f)) } };
    if (q.orderBy?.length)
      sq.orderBy = q.orderBy.map((o) => ({ field: { fieldPath: restFieldPath(splitDotted(o.field)) }, direction: o.dir === "desc" ? "DESCENDING" : "ASCENDING" }));
    if (q.limit !== undefined) sq.limit = q.limit;
    if (q.offset !== undefined) sq.offset = q.offset;
    const r = await fetch(this.url(`${parent}:runQuery`), {
      method: "POST",
      headers: this.headers(auth),
      body: JSON.stringify({ structuredQuery: sq }),
    });
    return classify(r.status, await r.text(), [200]);
  }

  private filter(f: OracleFilter): unknown {
    if (f.filters) return { compositeFilter: { op: f.op === "or" ? "OR" : "AND", filters: f.filters.map((x) => this.filter(x)) } };
    const field = { fieldPath: f.field === "__name__" ? "__name__" : restFieldPath(splitDotted(f.field!)) };
    if (f.op === "==" && f.value === null) return { unaryFilter: { op: "IS_NULL", field } };
    if (f.op === "!=" && f.value === null) return { unaryFilter: { op: "IS_NOT_NULL", field } };
    const ops: Record<string, string> = {
      "==": "EQUAL",
      "!=": "NOT_EQUAL",
      "<": "LESS_THAN",
      "<=": "LESS_THAN_OR_EQUAL",
      ">": "GREATER_THAN",
      ">=": "GREATER_THAN_OR_EQUAL",
      in: "IN",
      "not-in": "NOT_IN",
      "array-contains": "ARRAY_CONTAINS",
      "array-contains-any": "ARRAY_CONTAINS_ANY",
    };
    let value = f.value;
    if (f.field === "__name__") {
      const toRef = (v: Wire): Wire => (typeof v === "string" ? { __t: "ref", p: v } : v);
      value = Array.isArray(value) ? value.map(toRef) : toRef(value as Wire);
    }
    return { fieldFilter: { field, op: ops[f.op], value: this.value(value as Wire) } };
  }

  value(v: Wire): unknown {
    if (v === null) return { nullValue: null };
    if (typeof v === "boolean") return { booleanValue: v };
    if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    if (typeof v === "string") return { stringValue: v };
    if (Array.isArray(v)) return { arrayValue: { values: v.map((x) => this.value(x)) } };
    const t = (v as { __t?: unknown }).__t;
    if (t === "ts") {
      const o = v as { s: number; n: number };
      const iso = new Date(o.s * 1000).toISOString().replace(/\.\d{3}Z$/, "");
      return { timestampValue: `${iso}.${String(o.n).padStart(9, "0")}Z` };
    }
    if (t === "ref") return { referenceValue: `${this.root}/${(v as { p: string }).p}` };
    if (t === "bytes") return { bytesValue: (v as { b: string }).b };
    if (t === "geo") return { geoPointValue: { latitude: (v as { lat: number }).lat, longitude: (v as { lng: number }).lng } };
    if (t === "num") return { doubleValue: (v as { v: string }).v };
    if (t === "float") return { doubleValue: (v as { v: number }).v };
    const fields: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) fields[k] = this.value(x);
    return { mapValue: { fields } };
  }

  /** Splits a write's data into plain fields and field transforms (sentinels `{__fv: ...}`). */
  private split(data: Record<string, Wire>, prefix: string[], transforms: unknown[], deletes: string[][]): Record<string, Wire> {
    const out: Record<string, Wire> = {};
    for (const [k, v] of Object.entries(data)) {
      const segs = [...prefix, k];
      if (v && typeof v === "object" && !Array.isArray(v) && typeof (v as { __fv?: unknown }).__fv === "string") {
        const fv = v as { __fv: string; v?: Wire };
        const fieldPath = restFieldPath(segs);
        if (fv.__fv === "delete") deletes.push(segs);
        else if (fv.__fv === "serverTimestamp") transforms.push({ fieldPath, setToServerValue: "REQUEST_TIME" });
        else if (fv.__fv === "increment") transforms.push({ fieldPath, increment: this.value(fv.v as Wire) });
        else if (fv.__fv === "arrayUnion") transforms.push({ fieldPath, appendMissingElements: { values: (fv.v as Wire[]).map((x) => this.value(x)) } });
        else if (fv.__fv === "arrayRemove") transforms.push({ fieldPath, removeAllFromArray: { values: (fv.v as Wire[]).map((x) => this.value(x)) } });
        else throw new Error(`unknown transform ${fv.__fv}`);
        continue;
      }
      if (v && typeof v === "object" && !Array.isArray(v) && (v as { __t?: unknown }).__t === undefined) {
        out[k] = this.split(v as Record<string, Wire>, segs, transforms, deletes);
      } else out[k] = v;
    }
    return out;
  }

  private leafPaths(data: Record<string, Wire>, prefix: string[], out: string[][]): void {
    for (const [k, v] of Object.entries(data)) {
      const segs = [...prefix, k];
      if (v && typeof v === "object" && !Array.isArray(v) && (v as { __t?: unknown }).__t === undefined && (v as { __fv?: unknown }).__fv === undefined && Object.keys(v).length) {
        this.leafPaths(v as Record<string, Wire>, segs, out);
      } else if (!(v && typeof v === "object" && (v as { __fv?: unknown }).__fv !== undefined && (v as { __fv?: unknown }).__fv !== "delete")) out.push(segs);
    }
  }

  restWrite(w: OracleWrite): unknown {
    const name = `${this.root}/${w.path}`;
    if (w.op === "delete") return { delete: name };
    const transforms: unknown[] = [];
    const deletes: string[][] = [];
    const out: Record<string, unknown> = {};
    if (w.op === "update") {
      // Update keys are field paths: a.b sets the nested field.
      const nested: Record<string, Wire> = {};
      const mask: string[] = [];
      for (const [k, v] of Object.entries(w.data)) {
        const segs = splitDotted(k);
        if (v && typeof v === "object" && !Array.isArray(v) && typeof (v as { __fv?: unknown }).__fv === "string") {
          this.split({ [segs[segs.length - 1]]: v }, segs.slice(0, -1), transforms, deletes);
          if ((v as { __fv: string }).__fv === "delete") mask.push(restFieldPath(segs));
          continue;
        }
        let cur = nested;
        for (const s of segs.slice(0, -1)) cur = (cur[s] ??= {}) as Record<string, Wire>;
        cur[segs[segs.length - 1]] = v;
        mask.push(restFieldPath(segs));
      }
      out.update = { name, fields: (this.value(nested) as { mapValue: { fields: unknown } }).mapValue.fields };
      out.updateMask = { fieldPaths: mask };
      out.currentDocument = { exists: true };
    } else {
      const plain = this.split(w.data, [], transforms, deletes);
      out.update = { name, fields: (this.value(plain) as { mapValue: { fields: unknown } }).mapValue.fields };
      if (w.op === "create") out.currentDocument = { exists: false };
      if (w.op === "set" && w.merge) {
        let mask: string[][];
        if (w.merge === true) {
          mask = [];
          this.leafPaths(w.data, [], mask);
        } else mask = w.merge.map(splitDotted);
        out.updateMask = { fieldPaths: mask.map(restFieldPath) };
      }
    }
    if (transforms.length) out.updateTransforms = transforms;
    return out;
  }
}

function classify(status: number, body: string, okStatuses: number[]): OracleResult {
  if (okStatuses.includes(status)) return { verdict: "allow", status };
  let message = body;
  try {
    const j = JSON.parse(body);
    const e = Array.isArray(j) ? j[0]?.error : j.error;
    message = e?.message ?? body;
    if (e?.status === "PERMISSION_DENIED" || status === 403) return { verdict: "deny", status, message };
  } catch {
    /* not JSON */
  }
  if (status === 403) return { verdict: "deny", status, message };
  return { verdict: "error", status, message };
}
