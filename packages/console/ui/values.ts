// Firestore typed values (the REST JSON the console API speaks): display helpers and an editable tree model.

export type Typed = Record<string, any>;
export type Fields = Record<string, Typed>;

export type ValueType = "string" | "number" | "boolean" | "map" | "array" | "null" | "timestamp" | "geopoint" | "reference" | "bytes";
export const VALUE_TYPES: ValueType[] = ["string", "number", "boolean", "map", "array", "null", "timestamp", "geopoint", "reference", "bytes"];

export function typeOf(v: Typed): ValueType {
  if ("stringValue" in v) return "string";
  if ("integerValue" in v || "doubleValue" in v) return "number";
  if ("booleanValue" in v) return "boolean";
  if ("mapValue" in v) return "map";
  if ("arrayValue" in v) return "array";
  if ("timestampValue" in v) return "timestamp";
  if ("geoPointValue" in v) return "geopoint";
  if ("referenceValue" in v) return "reference";
  if ("bytesValue" in v) return "bytes";
  return "null";
}

/** "projects/p/databases/d/documents/a/b" -> "a/b". */
export function refPath(name: string): string {
  const i = name.indexOf("/documents/");
  return i >= 0 ? name.slice(i + "/documents/".length) : name;
}

export function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short" });
}

export function numberText(v: Typed): string {
  if ("integerValue" in v) return String(v.integerValue);
  const d = v.doubleValue;
  if (typeof d === "string") return d; // NaN, Infinity
  return Number.isInteger(d) ? d.toFixed(1) : String(d);
}

/** One-line preview of a value. */
export function preview(v: Typed, max = 80): string {
  const t = typeOf(v);
  let s: string;
  switch (t) {
    case "string":
      s = JSON.stringify(v.stringValue);
      break;
    case "number":
      s = numberText(v);
      break;
    case "boolean":
      s = String(v.booleanValue);
      break;
    case "null":
      s = "null";
      break;
    case "timestamp":
      s = formatTimestamp(v.timestampValue);
      break;
    case "geopoint":
      s = `[${v.geoPointValue.latitude ?? 0}° N, ${v.geoPointValue.longitude ?? 0}° E]`;
      break;
    case "reference":
      s = "/" + refPath(v.referenceValue);
      break;
    case "bytes":
      s = `${Math.floor(((v.bytesValue as string).length * 3) / 4)} bytes`;
      break;
    case "array": {
      const vals: Typed[] = v.arrayValue.values ?? [];
      s = `[${vals.map((x) => preview(x, 24)).join(", ")}]`;
      break;
    }
    case "map": {
      const f: Fields = v.mapValue.fields ?? {};
      s = `{${Object.entries(f)
        .map(([k, x]) => `${k}: ${preview(x, 24)}`)
        .join(", ")}}`;
      break;
    }
  }
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

export function sortedKeys(f: Fields): string[] {
  return Object.keys(f).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// ---------------------------------------------------------------- editable model

export interface EditNode {
  id: number;
  key: string;
  type: ValueType;
  /** Scalar text: string, number, "true"/"false", ISO timestamp, "lat,lng", reference path, base64. */
  text: string;
  children: EditNode[];
}

let nextId = 1;
export function newNode(key = "", type: ValueType = "string", text = ""): EditNode {
  return { id: nextId++, key, type, text, children: [] };
}

function toLocalInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return iso;
}

export function toEdit(key: string, v: Typed): EditNode {
  const t = typeOf(v);
  const n = newNode(key, t);
  switch (t) {
    case "string":
      n.text = v.stringValue;
      break;
    case "number":
      n.text = numberText(v);
      break;
    case "boolean":
      n.text = String(v.booleanValue);
      break;
    case "timestamp":
      n.text = toLocalInput(v.timestampValue);
      break;
    case "geopoint":
      n.text = `${v.geoPointValue.latitude ?? 0}, ${v.geoPointValue.longitude ?? 0}`;
      break;
    case "reference":
      n.text = refPath(v.referenceValue);
      break;
    case "bytes":
      n.text = v.bytesValue;
      break;
    case "array":
      n.children = (v.arrayValue.values ?? []).map((x: Typed, i: number) => toEdit(String(i), x));
      break;
    case "map":
      n.children = sortedKeys(v.mapValue.fields ?? {}).map((k) => toEdit(k, v.mapValue.fields[k]));
      break;
  }
  return n;
}

export function fieldsToEdit(f: Fields): EditNode[] {
  return sortedKeys(f).map((k) => toEdit(k, f[k]));
}

export class EditError extends Error {}

export function fromEdit(n: EditNode, ctx: { projectId: string; database: string }, where: string): Typed {
  const at = where || n.key || "value";
  switch (n.type) {
    case "string":
      return { stringValue: n.text };
    case "number": {
      const s = n.text.trim();
      if (/^-?\d+$/.test(s)) return { integerValue: s };
      if (s === "NaN" || s === "Infinity" || s === "-Infinity") return { doubleValue: s };
      const d = Number(s);
      if (!s || Number.isNaN(d)) throw new EditError(`${at}: "${n.text}" is not a number`);
      return { doubleValue: d };
    }
    case "boolean":
      return { booleanValue: n.text === "true" };
    case "null":
      return { nullValue: null };
    case "timestamp": {
      const d = new Date(n.text.trim());
      if (!n.text.trim() || Number.isNaN(d.getTime())) throw new EditError(`${at}: "${n.text}" is not a date and time`);
      // Keep sub-millisecond digits typed in RFC 3339 form.
      return { timestampValue: /^\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)$/.test(n.text.trim()) ? n.text.trim() : d.toISOString() };
    }
    case "geopoint": {
      const m = /^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(n.text);
      if (!m) throw new EditError(`${at}: a geopoint is "latitude, longitude"`);
      const latitude = Number(m[1]);
      const longitude = Number(m[2]);
      if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) throw new EditError(`${at}: latitude is -90..90 and longitude -180..180`);
      return { geoPointValue: { latitude, longitude } };
    }
    case "reference": {
      const p = n.text.trim().replace(/^\/+|\/+$/g, "");
      const segs = p.split("/");
      if (!p || segs.length % 2 || segs.some((s) => !s)) throw new EditError(`${at}: a reference is a document path like users/alice`);
      return { referenceValue: `projects/${ctx.projectId}/databases/${ctx.database}/documents/${p}` };
    }
    case "bytes": {
      const s = n.text.trim();
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4) throw new EditError(`${at}: bytes are base64`);
      return { bytesValue: s };
    }
    case "array":
      return { arrayValue: { values: n.children.map((c, i) => fromEdit(c, ctx, `${at}[${i}]`)) } };
    case "map":
      return { mapValue: { fields: editToFields(n.children, ctx, at) } };
  }
}

export function editToFields(nodes: EditNode[], ctx: { projectId: string; database: string }, where = ""): Fields {
  const out: Fields = {};
  for (const c of nodes) {
    const k = c.key.trim();
    if (!k) throw new EditError(`${where ? where + ": " : ""}every field needs a name`);
    if (k in out) throw new EditError(`${where ? where + ": " : ""}field "${k}" appears twice`);
    out[k] = fromEdit(c, ctx, where ? `${where}.${k}` : k);
  }
  return out;
}

export function defaultText(t: ValueType): string {
  if (t === "boolean") return "true";
  if (t === "number") return "0";
  if (t === "timestamp") return new Date().toISOString();
  if (t === "geopoint") return "0, 0";
  return "";
}

/** A typed value from the query builder's type + text (lists for in / not-in / array-contains-any). */
export function queryValue(type: ValueType, text: string, list: boolean, ctx: { projectId: string; database: string }): Typed {
  if (list) {
    const parts = text.split(",").map((s) => s.trim()).filter((s) => s !== "");
    return { arrayValue: { values: parts.map((p) => fromEdit(newNode("", type, p), ctx, "value")) } };
  }
  return fromEdit(newNode("", type, text), ctx, "value");
}
