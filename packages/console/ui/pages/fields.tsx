// Read-only field tree and the typed field editor used by the data browser.
import { useState } from "react";
import { go } from "../app";
import { Icon } from "../components";
import { defaultText, newNode, numberText, preview, refPath, sortedKeys, typeOf, VALUE_TYPES, formatTimestamp, type EditNode, type Fields, type Typed, type ValueType } from "../values";

function Value({ v }: { v: Typed }) {
  const t = typeOf(v);
  switch (t) {
    case "string":
      return <span className="v v-string">"{v.stringValue}"</span>;
    case "number":
      return <span className="v v-number">{numberText(v)}</span>;
    case "boolean":
      return <span className="v v-boolean">{String(v.booleanValue)}</span>;
    case "null":
      return <span className="v v-null">null</span>;
    case "timestamp":
      return (
        <span className="v v-timestamp" title={v.timestampValue}>
          {formatTimestamp(v.timestampValue)}
        </span>
      );
    case "reference": {
      const p = refPath(v.referenceValue);
      return (
        <span className="v v-reference" onClick={() => go("data", p)}>
          /{p}
        </span>
      );
    }
    default:
      return <span className={`v v-${t}`}>{preview(v)}</span>;
  }
}

function FieldRow({ name, v, depth }: { name: string; v: Typed; depth: number }) {
  const t = typeOf(v);
  const nested = t === "map" || t === "array";
  const [open, setOpen] = useState(depth < 1);
  const children: Array<[string, Typed]> =
    t === "map" ? sortedKeys(v.mapValue.fields ?? {}).map((k) => [k, v.mapValue.fields[k]]) : t === "array" ? (v.arrayValue.values ?? []).map((x: Typed, i: number) => [String(i), x]) : [];
  return (
    <>
      <div className="f-row" style={{ paddingLeft: 16 + depth * 18 }}>
        <span className={`toggle ${open ? "open" : ""}`} onClick={() => nested && setOpen((o) => !o)} style={{ visibility: nested ? "visible" : "hidden" }}>
          <Icon.chevron />
        </span>
        <span className="k">{name}</span>
        <span className="colon">:</span>
        {nested ? (
          <span className={`v v-${t}`} onClick={() => setOpen((o) => !o)} style={{ cursor: "pointer" }}>
            {open ? (t === "map" ? `{${children.length}}` : `[${children.length}]`) : preview(v)}
          </span>
        ) : (
          <Value v={v} />
        )}
        <span className="t">{t}</span>
      </div>
      {nested && open && children.map(([k, x]) => <FieldRow key={k} name={k} v={x} depth={depth + 1} />)}
    </>
  );
}

export function FieldTree({ fields }: { fields: Fields }) {
  const keys = sortedKeys(fields);
  if (!keys.length) return <div className="col-empty">This document has no fields.</div>;
  return (
    <>
      {keys.map((k) => (
        <FieldRow key={k} name={k} v={fields[k]} depth={0} />
      ))}
    </>
  );
}

// ------------------------------------------------------------------ editor

function update(nodes: EditNode[], id: number, fn: (n: EditNode) => EditNode | null): EditNode[] {
  const out: EditNode[] = [];
  for (const n of nodes) {
    if (n.id === id) {
      const r = fn(n);
      if (r) out.push(r);
    } else out.push(n.children.length ? { ...n, children: update(n.children, id, fn) } : n);
  }
  return out;
}

function ValueInput({ n, onChange }: { n: EditNode; onChange: (text: string) => void }) {
  if (n.type === "boolean")
    return (
      <select className="select sm" value={n.text} onChange={(e) => onChange(e.target.value)} aria-label="Value">
        <option value="true">true</option>
        <option value="false">false</option>
      </select>
    );
  if (n.type === "null") return <input className="input sm" disabled value="null" aria-label="Value" />;
  if (n.type === "map" || n.type === "array") return <span className="hint">{n.children.length ? `${n.children.length} ${n.type === "map" ? "fields" : "items"}` : "empty"}</span>;
  const placeholder: Record<string, string> = { timestamp: "2026-01-31T12:00:00Z", geopoint: "latitude, longitude", reference: "collection/document", bytes: "base64" };
  return <input className="input sm mono" value={n.text} placeholder={placeholder[n.type] ?? ""} onChange={(e) => onChange(e.target.value)} aria-label="Value" />;
}

function EditRows({ nodes, set, array }: { nodes: EditNode[]; set: (fn: (all: EditNode[]) => EditNode[]) => void; array?: boolean }) {
  return (
    <>
      {nodes.map((n, i) => (
        <div key={n.id}>
          <div className="fe-row">
            {array ? (
              <span className="fe-index">{i}</span>
            ) : (
              <input className="input sm mono" placeholder="field" value={n.key} aria-label="Field name" onChange={(e) => set((all) => update(all, n.id, (x) => ({ ...x, key: e.target.value })))} />
            )}
            <select
              className="select sm"
              value={n.type}
              aria-label="Type"
              onChange={(e) => {
                const type = e.target.value as ValueType;
                set((all) => update(all, n.id, (x) => ({ ...x, type, text: type === x.type ? x.text : defaultText(type), children: type === "map" || type === "array" ? x.children : [] })));
              }}
            >
              {VALUE_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
            <ValueInput n={n} onChange={(text) => set((all) => update(all, n.id, (x) => ({ ...x, text })))} />
            <button className="btn ghost sm icon" aria-label="Remove field" onClick={() => set((all) => update(all, n.id, () => null))}>
              <Icon.close />
            </button>
          </div>
          {(n.type === "map" || n.type === "array") && (
            <div className="fe-nest">
              <EditRows
                nodes={n.children}
                array={n.type === "array"}
                set={(fn) => set((all) => update(all, n.id, (x) => ({ ...x, children: fn(x.children) })))}
              />
              <button className="btn ghost sm fe-add" onClick={() => set((all) => update(all, n.id, (x) => ({ ...x, children: [...x.children, newNode(n.type === "array" ? String(x.children.length) : "")] })))}>
                <Icon.plus /> {n.type === "map" ? "Add field" : "Add item"}
              </button>
            </div>
          )}
        </div>
      ))}
    </>
  );
}

export function FieldEditor({ nodes, setNodes }: { nodes: EditNode[]; setNodes: (fn: (all: EditNode[]) => EditNode[]) => void }) {
  return (
    <div>
      <div className="fe-head">
        <span>Field</span>
        <span>Type</span>
        <span>Value</span>
        <span />
      </div>
      <div style={{ marginTop: 6 }}>
        <EditRows nodes={nodes} set={setNodes} />
      </div>
      <button className="btn sm fe-add" onClick={() => setNodes((all) => [...all, newNode()])}>
        <Icon.plus /> Add field
      </button>
    </div>
  );
}
