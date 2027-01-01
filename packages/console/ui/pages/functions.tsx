import { useEffect, useState } from "react";
import { api, get } from "../api";
import { Topbar, useSession } from "../app";
import { Confirm, ErrorBox, fmtAgo, fmtDate, fmtNum, Icon, Loading, Modal, useAsync, useToast } from "../components";

type Source = "trigger" | "event";
type Open = { source: Source; id: number } | null;
/** What a replay covers: some dead letters by key ("trigger:12"), or every open one. */
type Replay = { keys: string[] } | { all: true; open: number } | null;

const keyOf = (x: { source: Source; id: number }) => `${x.source}:${x.id}`;
/** A dead letter can be replayed while it is neither replayed nor already waiting for a replay. */
const replayable = (x: any) => !x.replayed_at && !x.replay_requested_at;

function ReplayState({ x }: { x: any }) {
  if (x.replayed_at) return <span className="badge green" title={`Replayed ${fmtDate(x.replayed_at)}`}>replayed</span>;
  if (x.replay_requested_at) return <span className="badge blue" title={`Asked ${fmtDate(x.replay_requested_at)} by ${x.replay_requested_by}`}>replay waiting</span>;
  if (x.replay_error) return <span className="badge red" title={x.replay_error}>replay failed</span>;
  return <span className="badge amber">open</span>;
}

function CursorState({ c }: { c: any }) {
  if (c.attempts > 0) return <span className="badge amber">retrying ({c.attempts})</span>;
  if (c.pending) return <span className="badge blue">catching up</span>;
  return <span className="badge green">up to date</span>;
}

function Cursors({ cursors, empty }: { cursors: any[]; empty: string }) {
  return (
    <>
      <table className="table">
        <thead>
          <tr>
            <th>Handler</th>
            <th className="num">Position</th>
            <th className="num">Pending</th>
            <th>State</th>
            <th>Runner</th>
            <th>Last error</th>
          </tr>
        </thead>
        <tbody>
          {cursors.map((c: any) => (
            <tr key={c.handler}>
              <td>
                <code>{c.handler}</code>
              </td>
              <td className="num mono">{fmtNum(c.position)}</td>
              <td className="num">{c.pending > 10000 ? "10,000+" : fmtNum(c.pending)}</td>
              <td>
                <CursorState c={c} />
              </td>
              <td className="muted">{c.lease_owner && c.lease_until && new Date(c.lease_until) > new Date() ? <code>{c.lease_owner}</code> : "idle"}</td>
              <td className="muted ellipsis" style={{ maxWidth: 320 }} title={c.last_error ?? ""}>
                {c.last_error ?? "-"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!cursors.length && <div className="empty">{empty}</div>}
    </>
  );
}

/** Dead letters of document triggers (path) and of auth and storage events (subject) in one table. */
function DeadLetters({
  rows,
  onOpen,
  selected,
  onSelect,
}: {
  rows: Array<any & { source: Source }>;
  onOpen: (o: Open) => void;
  selected: Set<string>;
  onSelect: (keys: string[], on: boolean) => void;
}) {
  const selectable = rows.filter(replayable).map(keyOf);
  const allOn = selectable.length > 0 && selectable.every((k) => selected.has(k));
  return (
    <>
      <table className="table">
        <thead>
          <tr>
            <th className="check">
              <input
                type="checkbox"
                aria-label="Select every open dead letter"
                checked={allOn}
                disabled={!selectable.length}
                onChange={(e) => onSelect(selectable, e.target.checked)}
              />
            </th>
            <th>When</th>
            <th>Handler</th>
            <th>Subject</th>
            <th>Event</th>
            <th className="num">Attempts</th>
            <th>State</th>
            <th>Error</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((x) => (
            <tr key={keyOf(x)} className="clickable" onClick={() => onOpen({ source: x.source, id: x.id })}>
              <td className="check" onClick={(e) => e.stopPropagation()}>
                <input
                  type="checkbox"
                  aria-label={`Select dead letter ${x.id}`}
                  checked={selected.has(keyOf(x))}
                  disabled={!replayable(x)}
                  onChange={(e) => onSelect([keyOf(x)], e.target.checked)}
                />
              </td>
              <td className="muted">{fmtAgo(x.created_at)}</td>
              <td>
                <code>{x.handler}</code>
              </td>
              <td className="mono ellipsis" style={{ maxWidth: 240 }} title={x.path ?? x.subject}>
                {x.path ?? x.subject}
              </td>
              <td>
                <span className="badge">{x.kind}</span>
              </td>
              <td className="num">{x.attempts}</td>
              <td>
                <ReplayState x={x} />
              </td>
              <td className="ellipsis" style={{ maxWidth: 300, color: "var(--red)" }}>
                {(x.error ?? "").split("\n")[0]}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!rows.length && (
        <div className="empty">
          <Icon.check />
          No dead letters. Every event was delivered.
        </div>
      )}
    </>
  );
}

/** Asks the server to replay; trigger and event dead letters go to their own endpoints, side by side. */
async function requestReplay(db: string, replay: NonNullable<Replay>, sources: Source[]): Promise<number> {
  const path = (s: Source) => (s === "trigger" ? "/functions/dead-letters/replay" : "/functions/event-dead-letters/replay");
  const calls =
    "keys" in replay
      ? sources
          .map((s) => ({ s, ids: replay.keys.filter((k) => k.startsWith(`${s}:`)).map((k) => Number(k.slice(s.length + 1))) }))
          .filter((c) => c.ids.length)
          .map((c) => api("POST", path(c.s), { params: { db }, body: { ids: c.ids } }))
      : sources.map((s) => api("POST", path(s), { params: { db }, body: { all: true } }));
  const results = await Promise.allSettled(calls);
  const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed.length) throw failed[0].reason;
  return results.reduce((n, r) => n + (r.status === "fulfilled" ? (r.value as any).requested : 0), 0);
}

export function FunctionsPage() {
  const { db } = useSession();
  const toast = useToast();
  const [tick, setTick] = useState(0);
  const r = useAsync(() => get("/functions", { db }), [db, tick]);
  const [open, setOpen] = useState<Open>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [replay, setReplay] = useState<Replay>(null);
  const letter = useAsync(
    () => (open === null ? Promise.resolve(null) : get(open.source === "trigger" ? `/functions/dead-letters/${open.id}` : `/functions/event-dead-letters/${open.id}`, { db })),
    [open?.source, open?.id, db, tick]
  );
  const d = r.data;
  const t = d?.triggers;
  const ev = d?.events;
  const dead = [...(t?.deadLetters ?? []).map((x: any) => ({ ...x, source: "trigger" })), ...(ev?.deadLetters ?? []).map((x: any) => ({ ...x, source: "event" }))].sort(
    (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
  );
  const counts = new Map<string, number>();
  for (const x of [...(t?.deadLetterCounts ?? []), ...(ev?.deadLetterCounts ?? [])]) if (x.open) counts.set(x.handler, (counts.get(x.handler) ?? 0) + x.open);
  const openCount = [...counts.values()].reduce((a, b) => a + b, 0);
  const sources: Source[] = [...(t ? (["trigger"] as const) : []), ...(ev ? (["event"] as const) : [])];
  const waiting = dead.some((x) => x.replay_requested_at && !x.replayed_at);
  // While a replay waits for a functions host, look again every few seconds.
  useEffect(() => {
    if (!waiting) return;
    const h = setTimeout(() => setTick((n) => n + 1), 2500);
    return () => clearTimeout(h);
  }, [waiting, r.data]);
  // Drop selections of letters that are no longer replayable (replayed, waiting, or gone).
  useEffect(() => {
    const ok = new Set(dead.filter(replayable).map(keyOf));
    setSelected((s) => (s.size && [...s].some((k) => !ok.has(k)) ? new Set([...s].filter((k) => ok.has(k))) : s));
  }, [r.data]);
  const select = (keys: string[], on: boolean) =>
    setSelected((s) => {
      const n = new Set(s);
      for (const k of keys) on ? n.add(k) : n.delete(k);
      return n;
    });
  const letterRow = open ? dead.find((x) => x.source === open.source && x.id === open.id) : undefined;
  return (
    <>
      <Topbar title="Functions">
        <button className="btn" onClick={() => setTick((n) => n + 1)}>
          <Icon.refresh /> Refresh
        </button>
      </Topbar>
      <div className="content">
        <ErrorBox error={r.error} />
        {r.loading && !d ? <Loading /> : null}
        {d && !d.installed && (
          <div className="notice">
            No functions host has used this database yet. Start one with <code>cinder serve --roles functions</code> and your functions folder.
          </div>
        )}
        {d?.installed && (
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div className="card">
              <div className="card-head">
                <h2>Dead letters</h2>
                {[...counts].map(([handler, n]) => (
                  <span key={handler} className="badge red">
                    {handler}: {n}
                  </span>
                ))}
                <div className="spacer" />
                <span className="hint">Events a handler failed on after every retry. Newest 100 of each kind.</span>
                <button className="btn sm" disabled={!selected.size} onClick={() => setReplay({ keys: [...selected] })}>
                  <Icon.refresh /> Replay selected{selected.size ? ` (${selected.size})` : ""}
                </button>
                <button className="btn sm" disabled={!openCount} onClick={() => setReplay({ all: true, open: openCount })}>
                  Replay all open
                </button>
              </div>
              <DeadLetters rows={dead} onOpen={setOpen} selected={selected} onSelect={select} />
            </div>
            {t && (
              <div className="card">
                <div className="card-head">
                  <h2>Document triggers</h2>
                  <span className="hint">Event log head v{fmtNum(t.logHead)}</span>
                </div>
                <Cursors cursors={t.cursors} empty="No document triggers have run." />
              </div>
            )}
            {ev && (
              <div className="card">
                <div className="card-head">
                  <h2>Auth and storage triggers</h2>
                  <span className="hint">Events outbox head #{fmtNum(ev.head)}</span>
                </div>
                <Cursors cursors={ev.cursors} empty="No auth or storage triggers have run." />
              </div>
            )}
            {t && t.schedules.length > 0 && (
              <div className="card">
                <div className="card-head">
                  <h2>Schedules</h2>
                </div>
                <table className="table">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Last run</th>
                      <th>Status</th>
                      <th className="num">Duration</th>
                      <th>Last error</th>
                    </tr>
                  </thead>
                  <tbody>
                    {t.schedules.map((s: any) => (
                      <tr key={s.name}>
                        <td>
                          <code>{s.name}</code>
                        </td>
                        <td className="muted">{fmtAgo(s.last_run_at)}</td>
                        <td>{s.last_status ? <span className={`badge ${s.last_status === "ok" ? "green" : "red"}`}>{s.last_status}</span> : "-"}</td>
                        <td className="num">{s.last_ms === null ? "-" : `${s.last_ms} ms`}</td>
                        <td className="muted ellipsis" style={{ maxWidth: 320 }}>
                          {s.last_error ?? "-"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
      {open !== null && (
        <Modal
          title="Dead letter"
          size="wide"
          sub={letter.data ? <code>{letter.data.handler} on {letter.data.path ?? letter.data.subject}</code> : undefined}
          onClose={() => setOpen(null)}
          foot={
            <>
              <button className="btn" onClick={() => setOpen(null)}>
                Close
              </button>
              {letterRow && replayable(letterRow) && (
                <button className="btn primary" onClick={() => setReplay({ keys: [keyOf(letterRow)] })}>
                  <Icon.refresh /> Replay
                </button>
              )}
            </>
          }
        >
          {letter.loading ? <Loading /> : null}
          <ErrorBox error={letter.error} />
          {letter.data && (
            <>
              {(letter.data.replay_requested_at || letter.data.replayed_at || letter.data.replay_error) && (
                <div className="field">
                  <label>Replay</label>
                  <div className="row">
                    <ReplayState x={letter.data} />
                    <span className="muted">
                      {letter.data.replayed_at
                        ? `replayed ${fmtDate(letter.data.replayed_at)}`
                        : letter.data.replay_requested_at
                          ? `asked ${fmtDate(letter.data.replay_requested_at)} by ${letter.data.replay_requested_by}; a functions host running ${letter.data.handler} picks it up`
                          : `last try ${fmtDate(letter.data.replay_attempted_at)}`}
                    </span>
                  </div>
                  {letter.data.replay_error && !letter.data.replayed_at && (
                    <pre className="json" style={{ color: "var(--red)" }}>
                      {letter.data.replay_error}
                    </pre>
                  )}
                </div>
              )}
              <div className="field">
                <label>Error</label>
                <pre className="json" style={{ color: "var(--red)" }}>
                  {letter.data.error}
                </pre>
              </div>
              <div className="field">
                <label>{open.source === "trigger" ? `Event (version ${letter.data.version})` : `Event #${letter.data.event_id} (${letter.data.kind})`}</label>
                <pre className="json">{JSON.stringify(letter.data.event, null, 2)}</pre>
              </div>
            </>
          )}
        </Modal>
      )}
      {replay && (
        <Confirm
          title={"keys" in replay ? (replay.keys.length === 1 ? "Replay this dead letter?" : `Replay ${replay.keys.length} dead letters?`) : replay.open === 1 ? "Replay the open dead letter?" : `Replay all ${fmtNum(replay.open)} open dead letters?`}
          body={
            <>
              Each handler runs once more for each event, with the event as it was when it failed, so it may repeat work the handler already did.
              A functions host that runs the handler picks this up within seconds, and the result shows here. The request is recorded in the audit log.
            </>
          }
          confirmLabel="Replay"
          onClose={() => setReplay(null)}
          onConfirm={async () => {
            const n = await requestReplay(db, replay, sources);
            toast(n === 1 ? "1 dead letter is waiting for replay" : `${fmtNum(n)} dead letters are waiting for replay`);
            setSelected(new Set());
            setTick((x) => x + 1);
          }}
        />
      )}
    </>
  );
}
