import { get } from "../api";
import { Topbar, useSession } from "../app";
import { ErrorBox, fmtAgo, fmtDate, fmtNum, Icon, Loading, useAsync } from "../components";
import { useState } from "react";

const AUTHORITY: Record<string, { label: string; badge: string; text: string }> = {
  firestore: { label: "Firestore is the source of truth", badge: "amber", text: "Writes land on Firestore and are copied here." },
  postgres: { label: "Postgres is the source of truth", badge: "green", text: "Writes land here and are mirrored to Firestore." },
  dual: { label: "Dual write", badge: "blue", text: "Both sides take writes during the switch." },
};

export function MigrationPage() {
  const { db } = useSession();
  const [refresh, setRefresh] = useState(0);
  const r = useAsync(() => get("/migration", { db, refresh: refresh ? 1 : undefined }), [db, refresh]);
  const d = r.data;
  const live: any[] = d?.liveCopy ?? [];
  const peak = Math.max(1, ...live.map((m) => m.applied + m.stale + m.skipped));
  const auth = d?.authority ? AUTHORITY[d.authority.authority] ?? { label: d.authority.authority, badge: "", text: "" } : null;
  const totals = (d?.collections ?? []).reduce((a: any, c: any) => ({ docs: a.docs + c.documents, fs: a.fs + (c.firestoreOrigin ?? 0), pg: a.pg + (c.postgresOnly ?? 0) }), { docs: 0, fs: 0, pg: 0 });
  return (
    <>
      <Topbar title="Migration">
        {d && <span className="hint">Computed {fmtAgo(d.computedAt)}</span>}
        <button className="btn" onClick={() => setRefresh((x) => x + 1)}>
          <Icon.refresh /> Recompute
        </button>
      </Topbar>
      <div className="content">
        <ErrorBox error={r.error} />
        {r.loading && !d ? <Loading /> : null}
        {d && (
          <>
            {!d.tracked && (
              <div className="notice" style={{ marginBottom: 16 }}>
                No migration from Firestore has run against this database (no live copy ledger). The counts below are what Postgres holds. Start one with <code>cinder-backfill</code> and <code>cinder-cdc</code>.
              </div>
            )}
            <div className="tiles">
              <div className="card tile">
                <div className="tile-label">Write authority</div>
                <div className="tile-value" style={{ fontSize: 17, marginTop: 10 }}>
                  {auth ? <span className={`badge ${auth.badge}`}>{auth.label}</span> : <span className="muted">Not set</span>}
                </div>
                <div className="tile-sub">{auth?.text || "Set by the cutover commands."}</div>
              </div>
              <div className="card tile">
                <div className="tile-label">Documents in Postgres</div>
                <div className="tile-value">{fmtNum(totals.docs)}</div>
                <div className="tile-sub">{d.collections.length} collection ids</div>
              </div>
              <div className="card tile">
                <div className="tile-label">Copied from Firestore</div>
                <div className="tile-value">{d.tracked ? fmtNum(totals.fs) : "-"}</div>
                <div className="tile-sub">{d.tracked ? `${fmtNum(totals.pg)} written on Postgres since` : "no ledger"}</div>
              </div>
              <div className="card tile">
                <div className="tile-label">Needs attention</div>
                <div className="tile-value">{d.conflicts === null && d.deadLetters === null ? "-" : fmtNum((d.conflicts ?? 0) + (d.deadLetters ?? 0) + (d.mirrorFailures ?? 0))}</div>
                <div className="tile-sub">
                  {d.conflicts ?? 0} conflicts, {d.deadLetters ?? 0} dead letters, {d.mirrorFailures ?? 0} mirror failures
                </div>
              </div>
            </div>
            <div className="grid-2">
              <div className="card">
                <div className="card-head">
                  <h2>Collections</h2>
                </div>
                <table className="table">
                  <thead>
                    <tr>
                      <th>Collection id</th>
                      <th className="num">Documents</th>
                      <th className="num">From Firestore</th>
                      <th className="num">Postgres writes</th>
                      <th>Last copied</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.collections.map((c: any) => (
                      <tr key={c.id}>
                        <td>
                          <a className="mono" href={`#/data/${encodeURIComponent(c.id)}`}>
                            {c.id}
                          </a>
                        </td>
                        <td className="num">{fmtNum(c.documents)}</td>
                        <td className="num">{c.firestoreOrigin === null ? "-" : fmtNum(c.firestoreOrigin)}</td>
                        <td className="num">{c.postgresOnly === null ? "-" : fmtNum(c.postgresOnly)}</td>
                        <td className="muted">{c.lastCopiedAt ? fmtAgo(c.lastCopiedAt) : "-"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {!d.collections.length && <div className="empty">No documents yet.</div>}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                <div className="card">
                  <div className="card-head">
                    <h2>Live copy, last hour</h2>
                  </div>
                  <div className="card-body">
                    {live.length ? (
                      <>
                        <div className="spark">
                          {live
                            .slice()
                            .reverse()
                            .map((m, i) => (
                              <span key={i} title={`${fmtDate(m.minute)}: ${m.applied} applied, lag ${m.lag_ms_avg} ms`} style={{ height: `${Math.max(3, ((m.applied + m.stale + m.skipped) / peak) * 100)}%` }} />
                            ))}
                        </div>
                        <dl className="kv" style={{ marginTop: 14 }}>
                          <dt>Applied</dt>
                          <dd>{fmtNum(live.reduce((a, m) => a + m.applied, 0))}</dd>
                          <dt>Average lag</dt>
                          <dd>{Math.round(live.reduce((a, m) => a + m.lag_ms_avg, 0) / live.length)} ms</dd>
                          <dt>Worst lag</dt>
                          <dd>{fmtNum(Math.max(...live.map((m) => m.lag_ms_max)))} ms</dd>
                          <dt>Held or dead</dt>
                          <dd>{fmtNum(live.reduce((a, m) => a + m.held + m.dead, 0))}</dd>
                        </dl>
                      </>
                    ) : (
                      <div className="empty">The live copy has not run in the last hour.</div>
                    )}
                  </div>
                </div>
                <div className="card">
                  <div className="card-head">
                    <h2>Backfill jobs</h2>
                  </div>
                  {d.backfill.length ? (
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Job</th>
                          <th className="num">Shards</th>
                          <th className="num">Documents</th>
                          <th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {d.backfill.map((j: any) => (
                          <tr key={j.job}>
                            <td>
                              <code>{j.job}</code>
                              <div className="hint">{j.source_kind}</div>
                            </td>
                            <td className="num">
                              {j.shards_done}/{j.shards}
                            </td>
                            <td className="num">{fmtNum(j.docs)}</td>
                            <td>{j.finished_at ? <span className="badge green">done {fmtAgo(j.finished_at)}</span> : <span className="badge amber">running</span>}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <div className="empty">No backfill has run.</div>
                  )}
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </>
  );
}
