import { useEffect, useState } from "react";
import { api, get } from "../api";
import { go, Topbar, useSession } from "../app";
import { Confirm, ErrorBox, fmtDate, Icon, Loading, Menu, Modal, useAsync, useToast } from "../components";
import { editToFields, fieldsToEdit, newNode, queryValue, VALUE_TYPES, type EditNode, type Fields, type ValueType } from "../values";
import { FieldEditor, FieldTree } from "./fields";

interface Doc {
  id: string;
  path: string;
  fields: Fields;
  createTime: string;
  updateTime: string;
  version: number;
}

const OPS = ["==", "!=", "<", "<=", ">", ">=", "in", "not-in", "array-contains", "array-contains-any"];
const LIST_OPS = new Set(["in", "not-in", "array-contains-any"]);

interface Where {
  id: number;
  field: string;
  op: string;
  type: ValueType;
  text: string;
}
interface Query {
  where: Where[];
  orderBy: { field: string; dir: "asc" | "desc" } | null;
  limit: number;
  group: boolean;
}

const lastSeg = (p: string) => p.slice(p.lastIndexOf("/") + 1);

function Crumbs({ path }: { path: string }) {
  const segs = path ? path.split("/") : [];
  const { db } = useSession();
  return (
    <div className="crumbs">
      <a className="home" href="#/data" aria-label="Root">
        <Icon.home />
      </a>
      <a href="#/data">{db}</a>
      {segs.map((s, i) => (
        <span key={i} className="row" style={{ gap: 2 }}>
          <span className="sep">/</span>
          <a href={`#/data/${encodeURI(segs.slice(0, i + 1).join("/"))}`}>{s}</a>
        </span>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ dialogs

function DocDialog({
  title,
  collection,
  doc,
  askId,
  askCollection,
  onClose,
  onSaved,
}: {
  title: string;
  collection: string;
  doc?: Doc;
  askId?: boolean;
  askCollection?: boolean;
  onClose: () => void;
  onSaved: (path: string) => void;
}) {
  const { db, projectId } = useSession();
  const [coll, setColl] = useState("");
  const [id, setId] = useState("");
  const [nodes, setNodes] = useState<EditNode[]>(() => (doc ? fieldsToEdit(doc.fields) : [newNode()]));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const save = async () => {
    setErr(null);
    let fields: Fields;
    try {
      fields = editToFields(nodes, { projectId, database: db });
    } catch (e) {
      setErr((e as Error).message);
      return;
    }
    const target = askCollection ? (collection ? `${collection}/${coll.trim()}` : coll.trim()) : collection;
    if (askCollection && (!coll.trim() || coll.includes("/"))) {
      setErr("Give the collection an id (no slashes).");
      return;
    }
    setBusy(true);
    try {
      const r = doc
        ? await api("PUT", "/document", { params: { db }, body: { path: doc.path, fields, ifVersion: doc.version } })
        : await api("POST", "/document", { params: { db }, body: { collection: target, id: id.trim() || undefined, fields } });
      toast(doc ? "Document saved" : "Document added");
      onSaved(r.doc.path);
      onClose();
    } catch (e) {
      setErr((e as any).code === "aborted" ? "Someone changed this document since you opened it. Close and reopen it to see the new version." : (e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal
      title={title}
      size="wide"
      sub={doc ? <code>{doc.path}</code> : collection ? <>in <code>{collection}</code></> : undefined}
      onClose={onClose}
      foot={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={busy}>
            {busy && <span className="spin" />}
            Save
          </button>
        </>
      }
    >
      {askCollection && (
        <div className="field">
          <label htmlFor="coll-id">Collection ID</label>
          <input id="coll-id" className="input mono" value={coll} onChange={(e) => setColl(e.target.value)} placeholder="e.g. products" autoFocus />
        </div>
      )}
      {askId && (
        <div className="field">
          <label htmlFor="doc-id">Document ID</label>
          <input id="doc-id" className="input mono" value={id} onChange={(e) => setId(e.target.value)} placeholder="Leave empty for an auto-ID" autoFocus={!askCollection} />
        </div>
      )}
      <FieldEditor nodes={nodes} setNodes={setNodes} />
      {err && <div className="error-box">{err}</div>}
    </Modal>
  );
}

function QueryDialog({ initial, collection, onClose, onRun }: { initial: Query | null; collection: string; onClose: () => void; onRun: (q: Query) => void }) {
  const [q, setQ] = useState<Query>(initial ?? { where: [{ id: 1, field: "", op: "==", type: "string", text: "" }], orderBy: null, limit: 50, group: false });
  const setW = (id: number, patch: Partial<Where>) => setQ((x) => ({ ...x, where: x.where.map((w) => (w.id === id ? { ...w, ...patch } : w)) }));
  return (
    <Modal
      title="Filter documents"
      sub={
        <>
          Runs a Firestore query on <code>{q.group ? lastSeg(collection) : collection}</code>
          {q.group ? " across every collection with this id" : ""}. Queries need the same indexes as on Firestore.
        </>
      }
      size="wide"
      onClose={onClose}
      foot={
        <>
          <label className="row left hint">
            <input type="checkbox" checked={q.group} onChange={(e) => setQ({ ...q, group: e.target.checked })} /> Collection group
          </label>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={() => onRun({ ...q, where: q.where.filter((w) => w.field.trim()) })}>
            Apply
          </button>
        </>
      }
    >
      <div>
        <div className="field">
          <label>Where</label>
        </div>
        {q.where.map((w) => (
          <div key={w.id} className="row" style={{ marginTop: 6 }}>
            <input className="input sm mono grow" placeholder="field path" value={w.field} onChange={(e) => setW(w.id, { field: e.target.value })} aria-label="Filter field" />
            <select className="select sm" value={w.op} onChange={(e) => setW(w.id, { op: e.target.value })} aria-label="Operator" style={{ width: 160 }}>
              {OPS.map((o) => (
                <option key={o}>{o}</option>
              ))}
            </select>
            <select className="select sm" value={w.type} onChange={(e) => setW(w.id, { type: e.target.value as ValueType })} aria-label="Value type" style={{ width: 110 }}>
              {VALUE_TYPES.filter((t) => t !== "map" && t !== "array").map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
            {w.type === "boolean" && !LIST_OPS.has(w.op) ? (
              <select className="select sm grow" value={w.text || "true"} onChange={(e) => setW(w.id, { text: e.target.value })} aria-label="Filter value">
                <option>true</option>
                <option>false</option>
              </select>
            ) : (
              <input
                className="input sm mono grow"
                placeholder={LIST_OPS.has(w.op) ? "a, b, c" : w.type === "null" ? "null" : "value"}
                disabled={w.type === "null"}
                value={w.text}
                onChange={(e) => setW(w.id, { text: e.target.value })}
                aria-label="Filter value"
              />
            )}
            <button className="btn ghost sm icon" aria-label="Remove filter" onClick={() => setQ((x) => ({ ...x, where: x.where.filter((y) => y.id !== w.id) }))}>
              <Icon.close />
            </button>
          </div>
        ))}
        <button className="btn ghost sm fe-add" onClick={() => setQ((x) => ({ ...x, where: [...x.where, { id: Date.now(), field: "", op: "==", type: "string", text: "" }] }))}>
          <Icon.plus /> Add condition
        </button>
      </div>
      <div className="row">
        <div className="field grow">
          <label>Order by</label>
          <div className="row">
            <input
              className="input sm mono grow"
              placeholder="field path (optional)"
              value={q.orderBy?.field ?? ""}
              onChange={(e) => setQ({ ...q, orderBy: e.target.value ? { field: e.target.value, dir: q.orderBy?.dir ?? "asc" } : null })}
              aria-label="Order by field"
            />
            <select className="select sm" value={q.orderBy?.dir ?? "asc"} disabled={!q.orderBy} onChange={(e) => q.orderBy && setQ({ ...q, orderBy: { ...q.orderBy, dir: e.target.value as "asc" | "desc" } })} aria-label="Direction">
              <option value="asc">ascending</option>
              <option value="desc">descending</option>
            </select>
          </div>
        </div>
        <div className="field" style={{ width: 110 }}>
          <label>Limit</label>
          <input className="input sm" type="number" min={1} max={1000} value={q.limit} onChange={(e) => setQ({ ...q, limit: Number(e.target.value) || 50 })} aria-label="Limit" />
        </div>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------ panels

function CollectionsPanel({ parent, selected, version, onChanged }: { parent: string; selected: string | null; version: number; onChanged: (p: string) => void }) {
  const { db } = useSession();
  const r = useAsync(() => get<{ ids: string[] }>("/collections", { db, parent }), [db, parent, version]);
  const [adding, setAdding] = useState(false);
  return (
    <div className="col">
      <div className="col-head">
        <div className="title ellipsis">
          {parent ? <Icon.doc /> : <Icon.data />}
          <span className="ellipsis mono">{parent ? lastSeg(parent) : db}</span>
        </div>
      </div>
      <div className="col-action" onClick={() => setAdding(true)} role="button">
        <Icon.plus /> Start collection
      </div>
      <div className="col-list">
        {r.loading && !r.data ? <Loading /> : null}
        <ErrorBox error={r.error} />
        {r.data?.ids.length === 0 && <div className="col-empty">No collections yet.</div>}
        {r.data?.ids.map((id) => {
          const p = parent ? `${parent}/${id}` : id;
          return (
            <div key={id} className={`col-item ${selected === p ? "active" : ""}`} onClick={() => go("data", p)}>
              <span className="ellipsis">{id}</span>
              <span className="chev">
                <Icon.chevron />
              </span>
            </div>
          );
        })}
      </div>
      {adding && <DocDialog title="Start a collection" collection={parent} askCollection askId onClose={() => setAdding(false)} onSaved={onChanged} />}
    </div>
  );
}

function DocumentsPanel({ collection, selected, version, onChanged }: { collection: string | null; selected: string | null; version: number; onChanged: (p: string) => void }) {
  const { db, projectId } = useSession();
  const [docs, setDocs] = useState<Doc[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [err, setErr] = useState<Error | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState<Query | null>(null);
  const [qInfo, setQInfo] = useState<{ ms: number } | null>(null);
  const [dialog, setDialog] = useState<"add" | "filter" | "delete" | null>(null);
  const toast = useToast();

  useEffect(() => setQuery(null), [collection]);

  const load = async (after: string | null) => {
    if (!collection) return;
    setLoading(true);
    setErr(null);
    try {
      if (query) {
        const where = query.where.map((w) => ({ field: w.field.trim(), op: w.op, value: queryValue(w.type, w.type === "boolean" && !w.text ? "true" : w.text, LIST_OPS.has(w.op), { projectId, database: db }) }));
        const r = await api("POST", "/query", { params: { db }, body: { collection: query.group ? lastSeg(collection) : collection, group: query.group, where, orderBy: query.orderBy ? [query.orderBy] : [], limit: query.limit } });
        setDocs(r.docs);
        setNext(null);
        setQInfo({ ms: r.ms });
      } else {
        const r = await get("/documents", { db, collection, after: after ?? undefined, pageSize: 50 });
        setDocs((d) => (after ? [...d, ...r.docs] : r.docs));
        setNext(r.next);
        setQInfo(null);
      }
    } catch (e) {
      setErr(e as Error);
      if (!after) setDocs([]);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    load(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collection, db, version, query]);

  if (!collection) return <div className="col"><div className="col-head" /></div>;
  return (
    <div className="col">
      <div className="col-head">
        <div className="title ellipsis">
          <Icon.collection />
          <span className="ellipsis mono">{lastSeg(collection)}</span>
        </div>
        <div className="spacer" />
        <button className={`btn sm ${query ? "accent" : "ghost"}`} onClick={() => setDialog("filter")} aria-label="Filter">
          <Icon.filter />
          Filter
        </button>
        <Menu label="Collection actions">
          {(close) => (
            <>
              <button
                onClick={() => {
                  close();
                  load(null);
                }}
              >
                Refresh
              </button>
              <hr />
              <button
                className="danger"
                onClick={() => {
                  close();
                  setDialog("delete");
                }}
              >
                Delete collection
              </button>
            </>
          )}
        </Menu>
      </div>
      <div className="col-action" onClick={() => setDialog("add")} role="button">
        <Icon.plus /> Add document
      </div>
      {query && (
        <div className="filter-bar">
          {query.where.map((w) => (
            <span key={w.id} className="chip">
              {w.field} {w.op} {w.type === "string" && !LIST_OPS.has(w.op) ? JSON.stringify(w.text) : w.text || w.type}
            </span>
          ))}
          {query.orderBy && (
            <span className="chip">
              order by {query.orderBy.field} {query.orderBy.dir}
            </span>
          )}
          {query.group && <span className="chip">collection group</span>}
          <span className="hint">
            {docs.length} result{docs.length === 1 ? "" : "s"}
            {qInfo ? ` in ${qInfo.ms} ms` : ""}
          </span>
          <div className="grow" />
          <button className="btn ghost sm" onClick={() => setQuery(null)}>
            Clear
          </button>
        </div>
      )}
      <div className="col-list">
        {err && (
          <div style={{ padding: 12 }}>
            <ErrorBox error={err} />
          </div>
        )}
        {!loading && !err && docs.length === 0 && <div className="col-empty">{query ? "No documents match this filter." : "This collection is empty."}</div>}
        {docs.map((d) => (
          <div key={d.path} className={`col-item ${selected === d.path ? "active" : ""}`} onClick={() => go("data", d.path)} title={d.path}>
            <span className="ellipsis">{query?.group ? d.path : d.id}</span>
            <span className="chev">
              <Icon.chevron />
            </span>
          </div>
        ))}
        {loading && <Loading />}
        {next && !loading && (
          <div className="col-more">
            <button className="btn sm" onClick={() => load(next)}>
              Load more
            </button>
          </div>
        )}
      </div>
      {dialog === "add" && <DocDialog title="Add a document" collection={collection} askId onClose={() => setDialog(null)} onSaved={onChanged} />}
      {dialog === "filter" && <QueryDialog initial={query} collection={collection} onClose={() => setDialog(null)} onRun={(q) => (setQuery(q), setDialog(null))} />}
      {dialog === "delete" && (
        <Confirm
          title="Delete collection?"
          danger
          body={
            <>
              Every document in <code>{collection}</code> and every subcollection under them is deleted. Listeners see the deletes. This cannot be undone.
            </>
          }
          confirmLabel="Delete collection"
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            const r = await api("DELETE", "/collection", { params: { db, path: collection } });
            toast(`Deleted ${r.deleted} document${r.deleted === 1 ? "" : "s"}`);
            const parent = collection.split("/").slice(0, -1).join("/");
            go("data", parent);
            onChanged(parent);
          }}
        />
      )}
    </div>
  );
}

function DocumentPanel({ path, version, onChanged }: { path: string | null; version: number; onChanged: (p: string) => void }) {
  const { db } = useSession();
  const r = useAsync(() => (path ? get<{ doc: Doc | null; collections: string[] }>("/document", { db, path }) : Promise.resolve(null)), [db, path, version]);
  const [dialog, setDialog] = useState<"edit" | "delete" | "subcollection" | null>(null);
  const [recursive, setRecursive] = useState(false);
  const toast = useToast();
  if (!path) {
    return (
      <div className="col">
        <div className="col-head" />
        <div className="empty" style={{ marginTop: 60 }}>
          <Icon.doc />
          Select a document to see its fields.
        </div>
      </div>
    );
  }
  const doc = r.data?.doc ?? null;
  const subs = r.data?.collections ?? [];
  return (
    <div className="col">
      <div className="col-head">
        <div className="title ellipsis">
          <Icon.doc />
          <span className="ellipsis mono">{lastSeg(path)}</span>
        </div>
        <div className="spacer" />
        {doc && (
          <button className="btn sm" onClick={() => setDialog("edit")}>
            <Icon.edit /> Edit
          </button>
        )}
        <Menu label="Document actions">
          {(close) => (
            <>
              <button
                onClick={() => {
                  close();
                  navigator.clipboard?.writeText(path);
                  toast("Path copied");
                }}
              >
                Copy path
              </button>
              {doc && (
                <button
                  onClick={() => {
                    close();
                    navigator.clipboard?.writeText(JSON.stringify({ name: path, fields: doc.fields }, null, 2));
                    toast("JSON copied");
                  }}
                >
                  Copy as JSON
                </button>
              )}
              <hr />
              <button
                className="danger"
                onClick={() => {
                  close();
                  setRecursive(false);
                  setDialog("delete");
                }}
              >
                Delete document
              </button>
            </>
          )}
        </Menu>
      </div>
      {r.loading && !r.data ? <Loading /> : null}
      <ErrorBox error={r.error} />
      {r.data && (
        <>
          {doc ? (
            <div className="doc-meta">
              <span>
                Created <b>{fmtDate(doc.createTime)}</b>
              </span>
              <span>
                Updated <b>{fmtDate(doc.updateTime)}</b>
              </span>
              <span>
                Version <b className="mono">{doc.version}</b>
              </span>
            </div>
          ) : (
            <div className="doc-meta">
              <span>This document does not exist{subs.length ? ", but it has subcollections" : ""}. It does not appear in queries.</span>
            </div>
          )}
          <div className="subcols">
            <div className="col-action" onClick={() => setDialog("subcollection")} role="button" style={{ borderBottom: "none" }}>
              <Icon.plus /> Start collection
            </div>
            {subs.map((c) => (
              <div key={c} className="col-item" onClick={() => go("data", `${path}/${c}`)}>
                <Icon.collection />
                <span className="ellipsis">{c}</span>
                <span className="chev">
                  <Icon.chevron />
                </span>
              </div>
            ))}
          </div>
          <div className="doc-fields">{doc && <FieldTree fields={doc.fields} />}</div>
        </>
      )}
      {dialog === "edit" && doc && <DocDialog title="Edit document" collection={path.split("/").slice(0, -1).join("/")} doc={doc} onClose={() => setDialog(null)} onSaved={onChanged} />}
      {dialog === "subcollection" && <DocDialog title="Start a collection" collection={path} askCollection askId onClose={() => setDialog(null)} onSaved={onChanged} />}
      {dialog === "delete" && (
        <Confirm
          title="Delete document?"
          danger
          body={
            <>
              <code>{path}</code> is deleted. Listeners see the delete. This cannot be undone.
            </>
          }
          extra={
            subs.length ? (
              <label className="row">
                <input type="checkbox" checked={recursive} onChange={(e) => setRecursive(e.target.checked)} /> Also delete its {subs.length} subcollection{subs.length === 1 ? "" : "s"}
              </label>
            ) : null
          }
          confirmLabel="Delete"
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            const res = await api("DELETE", "/document", { params: { db, path, recursive: recursive ? 1 : undefined } });
            toast(res.deleted > 1 ? `Deleted ${res.deleted} documents` : "Document deleted");
            const coll = path.split("/").slice(0, -1).join("/");
            go("data", coll);
            onChanged(coll);
          }}
        />
      )}
    </div>
  );
}

export function DataPage({ path }: { path: string }) {
  const clean = path.replace(/^\/+|\/+$/g, "");
  const segs = clean ? clean.split("/") : [];
  const n = segs.length;
  const parent = n === 0 ? "" : n % 2 ? segs.slice(0, n - 1).join("/") : segs.slice(0, n - 2).join("/");
  const coll = n === 0 ? null : n % 2 ? clean : segs.slice(0, n - 1).join("/");
  const doc = n && n % 2 === 0 ? clean : null;
  const [version, setVersion] = useState(0);
  const changed = (p: string) => {
    setVersion((v) => v + 1);
    if (p && p !== clean) go("data", p);
  };
  return (
    <>
      <Topbar title="Data">
        <button className="btn sm" onClick={() => setVersion((v) => v + 1)}>
          <Icon.refresh /> Refresh
        </button>
      </Topbar>
      <div className="content flush">
        <Crumbs path={clean} />
        <div className="columns">
          <CollectionsPanel parent={parent} selected={coll} version={version} onChanged={changed} />
          <DocumentsPanel collection={coll} selected={doc} version={version} onChanged={changed} />
          <DocumentPanel path={doc} version={version} onChanged={changed} />
        </div>
      </div>
    </>
  );
}

