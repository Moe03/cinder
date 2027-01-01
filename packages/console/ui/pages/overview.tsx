import { get } from "../api";
import { Topbar, useSession } from "../app";
import { ErrorBox, fmtBytes, fmtNum, Icon, Loading, useAsync } from "../components";
import { useEffect } from "react";

function uptime(start: number): string {
  if (!start) return "-";
  const s = Math.max(0, Math.floor(Date.now() / 1000 - start));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m ${s % 60}s`;
}

export function OverviewPage() {
  const { db, roles } = useSession();
  const o = useAsync(() => get("/overview", { db }), [db]);
  useEffect(() => {
    const t = setInterval(o.reload, 10_000);
    return () => clearInterval(t);
  }, [o.reload]);
  const d = o.data;
  const max = Math.max(1, ...(d?.collections ?? []).map((c: any) => c.documents));
  return (
    <>
      <Topbar title="Overview">
        <span className="badge green">
          <span className="dot pulse" /> Serving
        </span>
      </Topbar>
      <div className="content">
        <ErrorBox error={o.error} />
        {!d && o.loading ? (
          <Loading />
        ) : d ? (
          <>
            <div className="tiles">
              <div className="card tile">
                <div className="tile-label">
                  Documents
                </div>
                <div className="tile-value">{fmtNum(d.documents)}</div>
                <div className="tile-sub">{d.documentsExact ? "exact count" : "planner estimate"}</div>
              </div>
              <div className="card tile">
                <div className="tile-label">Users</div>
                <div className="tile-value">{d.users === null ? "-" : fmtNum(d.users)}</div>
                <div className="tile-sub">{d.users === null ? "auth role not on here" : "accounts in @cinderdb/auth"}</div>
              </div>
              <div className="card tile">
                <div className="tile-label">Live connections</div>
                <div className="tile-value">{d.live ? fmtNum(d.live.connections) : "-"}</div>
                <div className="tile-sub">{d.live ? `${fmtNum(d.live.subscriptions)} listeners` : "metrics are off"}</div>
              </div>
              <div className="card tile">
                <div className="tile-label">Change feed lag</div>
                <div className="tile-value">{d.live ? `${(d.live.feedLagSeconds * 1000).toFixed(0)} ms` : "-"}</div>
                <div className="tile-sub">commit to listeners</div>
              </div>
            </div>
            <div className="grid-2">
              <div className="card">
                <div className="card-head">
                  <h2>Largest collections</h2>
                  <div className="spacer" />
                  <a className="btn sm" href="#/data">
                    Open data
                  </a>
                </div>
                <div className="card-body">
                  {d.collections.length === 0 ? (
                    <div className="empty">No documents yet.</div>
                  ) : (
                    d.collections.map((c: any) => (
                      <div className="bar-row" key={c.id}>
                        <a className="mono ellipsis" href={`#/data/${encodeURIComponent(c.id)}`}>
                          {c.id}
                        </a>
                        <div className="bar">
                          <span style={{ width: `${Math.max(2, (c.documents / max) * 100)}%` }} />
                        </div>
                        <div className="num muted" style={{ textAlign: "right" }}>
                          {fmtNum(c.documents)}
                        </div>
                      </div>
                    ))
                  )}
                  <div className="hint" style={{ marginTop: 8 }}>
                    Grouped by collection id at any depth.
                  </div>
                </div>
              </div>
              <div className="card">
                <div className="card-head">
                  <h2>This server</h2>
                </div>
                <div className="card-body">
                  <dl className="kv">
                    <dt>Database</dt>
                    <dd>
                      <code>{d.database}</code> <span className="muted">schema {d.schema}</span>
                    </dd>
                    <dt>Roles</dt>
                    <dd>{roles.join(", ")}</dd>
                    <dt>PostgreSQL</dt>
                    <dd>{d.postgres?.version ?? "-"}</dd>
                    <dt>Database size</dt>
                    <dd>{fmtBytes(d.postgres?.databaseBytes)}</dd>
                    <dt>Documents table</dt>
                    <dd>{fmtBytes(d.postgres?.tableBytes)}</dd>
                    <dt>Head version</dt>
                    <dd className="mono">{fmtNum(d.headVersion)}</dd>
                    {d.live && (
                      <>
                        <dt>Uptime</dt>
                        <dd>{uptime(d.live.startTime)}</dd>
                        <dt>Memory (RSS)</dt>
                        <dd>{fmtBytes(d.live.rssBytes)}</dd>
                        <dt>Gateway messages</dt>
                        <dd>{fmtNum(d.live.messages)}</dd>
                        <dt>Policy denies</dt>
                        <dd>{fmtNum(d.live.denies)}</dd>
                        <dt>Postgres ping</dt>
                        <dd>{(d.live.pgPingSeconds * 1000).toFixed(1)} ms</dd>
                      </>
                    )}
                  </dl>
                </div>
              </div>
            </div>
          </>
        ) : null}
      </div>
    </>
  );
}
