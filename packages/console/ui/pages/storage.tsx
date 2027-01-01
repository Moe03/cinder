import { useRef, useState } from "react";
import { api, apiUrl, get } from "../api";
import { go, Topbar, useSession } from "../app";
import { Confirm, ErrorBox, fmtBytes, fmtDate, Icon, Loading, useAsync, useToast } from "../components";

interface Obj {
  name: string;
  size: number;
  contentType: string | null;
  updated: string | null;
  timeCreated: string | null;
  md5Hash: string | null;
  customMetadata: Record<string, string>;
  cacheControl: string | null;
}

const isImage = (t: string | null) => !!t && /^image\/(png|jpeg|gif|webp|avif|bmp)$/i.test(t);
const base = (p: string) => p.replace(/\/$/, "").split("/").pop() ?? p;

export function StoragePage({ rest }: { rest: string }) {
  const { buckets } = useSession();
  const i = rest.indexOf("/");
  const bucket = (i < 0 ? rest : rest.slice(0, i)) || buckets[0] || "";
  const prefix = i < 0 ? "" : rest.slice(i + 1);
  const [selected, setSelected] = useState<Obj | null>(null);
  const [tick, setTick] = useState(0);
  const [confirm, setConfirm] = useState<Obj | null>(null);
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const list = useAsync(() => (bucket ? get<{ prefixes: string[]; items: Obj[]; nextPageToken: string | null }>("/storage/list", { bucket, prefix }) : Promise.resolve(null)), [bucket, prefix, tick]);
  const open = (p: string) => {
    setSelected(null);
    go("storage", `${bucket}/${p}`);
  };
  const segs = prefix.split("/").filter(Boolean);

  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setUploading(true);
    try {
      for (const f of Array.from(files)) {
        await api("PUT", "/storage/upload", { params: { bucket, path: prefix + f.name }, raw: f, contentType: f.type || "application/octet-stream" });
      }
      toast(files.length === 1 ? `Uploaded ${files[0].name}` : `Uploaded ${files.length} files`);
      setTick((t) => t + 1);
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  };

  return (
    <>
      <Topbar title="Storage">
        {buckets.length > 1 && (
          <select className="select" value={bucket} onChange={(e) => go("storage", e.target.value)} aria-label="Bucket">
            {buckets.map((b) => (
              <option key={b}>{b}</option>
            ))}
          </select>
        )}
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => upload(e.target.files)} data-testid="upload-input" />
        <button className="btn primary" onClick={() => fileInput.current?.click()} disabled={uploading || !bucket}>
          {uploading ? <span className="spin" /> : <Icon.upload />} Upload files
        </button>
      </Topbar>
      <div className="content">
        <div className="storage">
          <div className="card">
            <div className="crumbs" style={{ borderRadius: "10px 10px 0 0" }}>
              <a className="home" href={`#/storage/${encodeURI(bucket)}`} aria-label="Bucket root">
                <Icon.storage />
              </a>
              <a href={`#/storage/${encodeURI(bucket)}`}>gs://{bucket}</a>
              {segs.map((s, k) => (
                <span key={k} className="row" style={{ gap: 2 }}>
                  <span className="sep">/</span>
                  <a href={`#/storage/${encodeURI(bucket + "/" + segs.slice(0, k + 1).join("/") + "/")}`}>{s}</a>
                </span>
              ))}
            </div>
            <ErrorBox error={list.error} />
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th className="num">Size</th>
                  <th>Type</th>
                  <th>Last modified</th>
                </tr>
              </thead>
              <tbody>
                {list.data?.prefixes.map((p) => (
                  <tr key={p} className="clickable" onClick={() => open(p)}>
                    <td>
                      <div className="row">
                        <span className="file-icon folder">
                          <Icon.folder />
                        </span>
                        <span style={{ fontWeight: 550 }}>{base(p)}/</span>
                      </div>
                    </td>
                    <td className="num muted">-</td>
                    <td className="muted">Folder</td>
                    <td className="muted">-</td>
                  </tr>
                ))}
                {list.data?.items.map((o) => (
                  <tr key={o.name} className="clickable" onClick={() => setSelected(o)} style={selected?.name === o.name ? { background: "var(--accent-soft)" } : undefined}>
                    <td>
                      <div className="row">
                        <span className={`file-icon ${isImage(o.contentType) ? "image" : ""}`}>{isImage(o.contentType) ? <Icon.image /> : <Icon.file />}</span>
                        <span className="ellipsis">{base(o.name)}</span>
                      </div>
                    </td>
                    <td className="num">{fmtBytes(o.size)}</td>
                    <td className="muted mono" style={{ fontSize: 12 }}>
                      {o.contentType ?? "-"}
                    </td>
                    <td className="muted">{fmtDate(o.updated)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {list.loading && <Loading />}
            {!list.loading && list.data && !list.data.prefixes.length && !list.data.items.length && (
              <div className="empty">
                <Icon.folder />
                {prefix ? "This folder is empty." : "This bucket is empty. Upload a file to start."}
              </div>
            )}
          </div>
          <div className="card" style={{ position: "sticky", top: 0 }}>
            {selected ? (
              <>
                <div className="card-head">
                  <h2 className="ellipsis">{base(selected.name)}</h2>
                  <div className="spacer" />
                  <button className="btn ghost sm icon" aria-label="Close details" onClick={() => setSelected(null)}>
                    <Icon.close />
                  </button>
                </div>
                <div className="card-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                  <div className="preview">
                    {isImage(selected.contentType) ? (
                      <img src={apiUrl("/storage/download", { bucket, path: selected.name, inline: 1 })} alt={base(selected.name)} />
                    ) : (
                      <span className="big-icon">
                        <Icon.file />
                      </span>
                    )}
                  </div>
                  <dl className="kv" style={{ gridTemplateColumns: "100px 1fr" }}>
                    <dt>Size</dt>
                    <dd>{fmtBytes(selected.size)}</dd>
                    <dt>Type</dt>
                    <dd className="mono" style={{ fontSize: 12 }}>
                      {selected.contentType ?? "-"}
                    </dd>
                    <dt>Created</dt>
                    <dd>{fmtDate(selected.timeCreated)}</dd>
                    <dt>Updated</dt>
                    <dd>{fmtDate(selected.updated)}</dd>
                    <dt>Path</dt>
                    <dd className="mono" style={{ fontSize: 12, wordBreak: "break-all" }}>
                      {selected.name}
                    </dd>
                    {selected.md5Hash && (
                      <>
                        <dt>MD5</dt>
                        <dd className="mono" style={{ fontSize: 12, wordBreak: "break-all" }}>
                          {selected.md5Hash}
                        </dd>
                      </>
                    )}
                    {Object.entries(selected.customMetadata).map(([k, v]) => (
                      <span key={k} style={{ display: "contents" }}>
                        <dt className="ellipsis">{k}</dt>
                        <dd className="mono" style={{ fontSize: 12 }}>
                          {v}
                        </dd>
                      </span>
                    ))}
                  </dl>
                  <div className="row">
                    <a className="btn primary grow" href={apiUrl("/storage/download", { bucket, path: selected.name })} download={base(selected.name)}>
                      <Icon.download /> Download
                    </a>
                    <button className="btn" onClick={() => setConfirm(selected)} aria-label="Delete file">
                      <Icon.trash />
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <div className="empty" style={{ padding: "56px 16px" }}>
                <Icon.file />
                Select a file to preview it and see its metadata.
              </div>
            )}
          </div>
        </div>
      </div>
      {confirm && (
        <Confirm
          title="Delete file?"
          danger
          body={
            <>
              <code>{confirm.name}</code> is deleted from <code>{bucket}</code>. Download links to it stop working. This cannot be undone.
            </>
          }
          confirmLabel="Delete file"
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            await api("DELETE", "/storage/object", { params: { bucket, path: confirm.name } });
            toast("File deleted");
            setSelected(null);
            setTick((t) => t + 1);
          }}
        />
      )}
    </>
  );
}
