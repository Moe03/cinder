import { useEffect, useRef, useState } from "react";
import { apiUrl } from "../api";
import { Topbar, useSession } from "../app";
import { Icon } from "../components";

interface Change {
  path: string;
  kind: "created" | "updated" | "deleted";
  version: number;
  at: string;
  fresh?: boolean;
}

const KIND_BADGE: Record<string, string> = { created: "green", updated: "blue", deleted: "red" };
const MAX = 500;

export function LivePage() {
  const { db } = useSession();
  const [prefix, setPrefix] = useState("");
  const [applied, setApplied] = useState("");
  const [changes, setChanges] = useState<Change[]>([]);
  const [paused, setPaused] = useState(false);
  const [state, setState] = useState<"connecting" | "live" | "error">("connecting");
  const [counts, setCounts] = useState({ created: 0, updated: 0, deleted: 0 });
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useEffect(() => {
    setChanges([]);
    setCounts({ created: 0, updated: 0, deleted: 0 });
    setState("connecting");
    const es = new EventSource(apiUrl("/live", { db, prefix: applied }));
    es.addEventListener("backlog", (e) => {
      const xs: Change[] = JSON.parse((e as MessageEvent).data);
      setChanges(xs.reverse());
      setState("live");
    });
    es.addEventListener("changes", (e) => {
      if (pausedRef.current) return;
      const xs: Change[] = JSON.parse((e as MessageEvent).data);
      setCounts((c) => {
        const n = { ...c };
        for (const x of xs) n[x.kind]++;
        return n;
      });
      setChanges((cur) => [...xs.reverse().map((x) => ({ ...x, fresh: true })), ...cur.map((c) => (c.fresh ? { ...c, fresh: false } : c))].slice(0, MAX));
    });
    es.addEventListener("error", () => setState(es.readyState === EventSource.CLOSED ? "error" : "connecting"));
    es.addEventListener("open", () => setState("live"));
    return () => es.close();
  }, [db, applied]);

  return (
    <>
      <Topbar title="Live changes">
        {state === "live" ? (
          <span className="badge green">
            <span className="dot pulse" /> Streaming
          </span>
        ) : state === "connecting" ? (
          <span className="badge amber">Connecting</span>
        ) : (
          <span className="badge red">Disconnected</span>
        )}
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            setApplied(prefix.trim().replace(/^\/+/, ""));
          }}
        >
          <input className="input mono" style={{ width: 260 }} placeholder="Path prefix, e.g. rooms/" value={prefix} onChange={(e) => setPrefix(e.target.value)} aria-label="Path prefix" />
          <button className="btn" type="submit">
            Apply
          </button>
        </form>
        <button className="btn" onClick={() => setPaused((p) => !p)}>
          {paused ? <Icon.play /> : <Icon.pause />} {paused ? "Resume" : "Pause"}
        </button>
      </Topbar>
      <div className="content">
        <div className="tiles" style={{ gridTemplateColumns: "repeat(3, minmax(0, 1fr))" }}>
          {(["created", "updated", "deleted"] as const).map((k) => (
            <div className="card tile" key={k}>
              <div className="tile-label">
                <span className={`badge ${KIND_BADGE[k]}`}>{k}</span> since you opened this page
              </div>
              <div className="tile-value">{counts[k].toLocaleString()}</div>
            </div>
          ))}
        </div>
        <div className="card">
          <div className="card-head">
            <h2>Recent writes</h2>
            <span className="hint">Paths and versions only, in commit order, from the same change feed listeners use.</span>
          </div>
          {changes.length === 0 ? (
            <div className="empty">
              <Icon.live />
              {state === "live" ? "Waiting for the next write…" : "Connecting to the change feed…"}
            </div>
          ) : (
            changes.map((c) => (
              <div key={`${c.version}:${c.path}`} className={`live-row ${c.fresh ? "fresh" : ""}`}>
                <span className="time">{new Date(c.at).toLocaleTimeString()}</span>
                <span>
                  <span className={`badge ${KIND_BADGE[c.kind]}`}>{c.kind}</span>
                </span>
                {c.kind === "deleted" ? (
                  <span className="path muted">{c.path}</span>
                ) : (
                  <a className="path" href={`#/data/${encodeURI(c.path)}`}>
                    {c.path}
                  </a>
                )}
                <span className="ver">v{c.version}</span>
              </div>
            ))
          )}
        </div>
      </div>
    </>
  );
}
