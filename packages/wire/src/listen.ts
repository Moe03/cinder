// Firestore's Listen (watch) and Write streams on cinder's change feed.
//
// Listen protocol, per target:
//   TargetChange ADD -> DocumentChange* -> TargetChange CURRENT (resume token) -> global NO_CHANGE (read time)
// and afterwards, for every committed change: DocumentChange / DocumentDelete / DocumentRemove, a NO_CHANGE with a
// fresh resume token for the target, and a global NO_CHANGE (empty target ids + read time), which is when the SDKs
// raise a snapshot.
//
// Resume tokens carry the change-feed version the target reflected. A resumed document target or unwindowed query
// target gets only what changed after that version (deletes and documents that left the query included, from the
// tombstones and versions in docstore_docs), followed by an ExistenceFilter with the target's size so a client whose
// cache disagrees re-listens from scratch. Windowed queries (limit, offset, cursors) are RESET and sent in full.
//
// Read times are the change feed's (realtime changefeed.ts "Read times"): every change sent after a snapshot has a
// later update time. The SDKs drop an update that is not newer than the version they hold, and a document target
// that is CURRENT without the document holds "missing at readTime", so a wall-clock read time would hide a write
// from a transaction that started before it and committed after it. A deleted or removed document's readTime is its
// tombstone's update time (its version), the snapshot's read time when it never existed.

import type { QuerySpec, TimeValue } from "@cinderdb/core";
import { quoteIdent } from "@cinderdb/core";
import { isWindowed } from "@cinderdb/realtime/engine";
import type { RawDoc, SubscriptionHub, TsJson } from "@cinderdb/realtime";
import { WireError, codeOf, grpcStatusOf, publicMessage } from "./errors";
import type { Caller, FirestoreService } from "./firestore";
import { commitJson, rfcOf } from "./firestore";
import { translateQuery } from "./query";
import { docPathOf, documentName, parentPathOf } from "./values";

const TOKEN_PREFIX = Buffer.from("c1");

export function resumeToken(version: number): string {
  const b = Buffer.alloc(10);
  TOKEN_PREFIX.copy(b, 0);
  b.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(version))), 2);
  return b.toString("base64");
}

export function parseResumeToken(tok: unknown): number | null {
  if (typeof tok !== "string" || !tok) return null;
  const b = Buffer.from(tok, "base64");
  if (b.length !== 10 || b[0] !== TOKEN_PREFIX[0] || b[1] !== TOKEN_PREFIX[1]) return null;
  return Number(b.readBigUInt64BE(2));
}

interface Target {
  id: number;
  kind: "docs" | "query";
  access: "read" | "list";
  /** What the target was authorized for (re-checked on re-auth). */
  checks: (string | QuerySpec)[];
  spec?: QuerySpec;
  unsubs: (() => void)[];
  current: boolean;
  /** Paths currently in the target (for ExistenceFilter counts and windowed resets). */
  members: Set<string>;
  version: number;
  once: boolean;
  removed: boolean;
}

const MAX_TARGETS = 500;

const micros = (t: TimeValue | { __t: "ts"; s: number; n: number }): bigint =>
  "__t" in t ? BigInt(t.s) * 1_000_000n + BigInt(Math.floor((t.n || 0) / 1000)) : BigInt(t.seconds) * 1_000_000n + BigInt(Math.floor((t.nanos || 0) / 1000));

const fromMicros = (us: bigint): TimeValue => ({ seconds: Number(us / 1_000_000n), nanos: Number(us % 1_000_000n) * 1000 });

export async function listenStream(svc: FirestoreService, c0: Caller, reqs: AsyncIterable<any>, send: (r: any) => void, signal: AbortSignal): Promise<void> {
  if (!svc.hubs.size) throw new WireError("unimplemented", "Listen is not available: this server has no change feed");
  // The hub of the stream's database, set with its first request.
  let hub: SubscriptionHub | null = null;
  let c = c0;
  const targets = new Map<number, Target>();
  let chain: Promise<void> = Promise.resolve();
  let lastRead = 0n;
  let ended = false;
  let endError: unknown = null;
  let finishStream: (() => void) | null = null;
  const done = new Promise<void>((r) => (finishStream = r));
  let db: ReturnType<FirestoreService["database"]> | null = null;

  const end = (e: unknown) => {
    if (ended) return;
    ended = true;
    endError = e;
    for (const t of targets.values()) for (const u of t.unsubs) u();
    targets.clear();
    finishStream?.();
  };
  signal.addEventListener("abort", () => end(null), { once: true });

  const enqueue = (fn: () => Promise<void>) => {
    chain = chain.then(async () => {
      if (ended) return;
      try {
        await fn();
      } catch (e) {
        end(e);
      }
    });
  };

  /** A snapshot's read time from the feed's bound; never earlier than one this stream already sent. */
  const readTime = (bound: TsJson): string => {
    let us = micros(bound);
    if (us < lastRead) us = lastRead;
    lastRead = us;
    return rfcOf(fromMicros(us));
  };
  /** A deleted or removed document's version (see header). */
  const removedAt = (us: bigint, bound: TsJson): string => (us > 0n ? rfcOf(fromMicros(us)) : readTime(bound));

  /**
   * The read time of a target's first snapshot. The event's own is the feed's last computed one, which can be older
   * than a read time the client saw from another server process before it reconnected here; the SDKs do not raise
   * such a snapshot. So it is computed now, for the feed position the event was delivered at (call this from the
   * listener callback itself, where the feed's watermark is that position).
   */
  const firstReadTime = (e: { readTime: TsJson }): Promise<TsJson> =>
    hub!.feed.readTimeAt(hub!.feed.watermark).then(
      (t) => (micros(t) > micros(e.readTime) ? t : e.readTime),
      (err) => {
        svc.onError(err);
        return e.readTime;
      }
    );

  // A global NO_CHANGE tells the client every target is consistent at its read time, so for a live change it goes out
  // once all the changes of that feed batch are sent: the hub calls every listener of a batch synchronously,
  // and the flush is queued behind those calls. Sent earlier, a document target whose change is later in the same
  // batch would be taken as "missing at readTime" and its change dropped as outdated.
  let globalBound: TsJson | null = null;
  let globalQueued = false;
  const global = (bound: TsJson) => {
    if (!globalBound || micros(bound) > micros(globalBound)) globalBound = bound;
    if (globalQueued) return;
    globalQueued = true;
    queueMicrotask(() =>
      enqueue(async () => {
        globalQueued = false;
        const b = globalBound;
        globalBound = null;
        if (b) send({ targetChange: { targetChangeType: "NO_CHANGE", readTime: readTime(b) } });
      })
    );
  };

  const removeTarget = (t: Target, cause?: unknown) => {
    if (t.removed) return;
    t.removed = true;
    for (const u of t.unsubs) u();
    targets.delete(t.id);
    const tc: any = { targetChangeType: "REMOVE", targetIds: [t.id] };
    if (cause) tc.cause = { code: grpcStatusOf(cause), message: publicMessage(cause) };
    send({ targetChange: tc });
  };

  const failTarget = (t: Target, e: unknown) => {
    if (codeOf(e) === "internal") svc.onError(e);
    enqueue(async () => removeTarget(t, e));
  };

  // Token expiry and periodic re-authentication (revocation, claims changes), as the gateway does.
  let authTimer: ReturnType<typeof setTimeout> | null = null;
  let reauthTimer: ReturnType<typeof setTimeout> | null = null;
  const armExpiry = () => {
    if (authTimer) clearTimeout(authTimer);
    authTimer = null;
    if (c.admin || !Number.isFinite(c.expiresAt)) return;
    const at = c.expiresAt + svc.authGraceMs - Date.now();
    authTimer = setTimeout(() => end(new WireError("unauthenticated", "Auth token expired.")), Math.max(0, Math.min(at, 2 ** 31 - 1)));
    authTimer.unref?.();
  };
  const scheduleReauth = () => {
    if (c.admin || svc.reauthIntervalMs <= 0) return;
    reauthTimer = setTimeout(async () => {
      reauthTimer = null;
      if (ended) return;
      try {
        if (!c.admin && c.token) {
          const fresh = await svc.caller(c.info);
          if (fresh.admin || fresh.uid !== c.uid) return end(new WireError("unauthenticated", "Auth token revoked."));
          c = fresh;
          armExpiry();
        }
        for (const t of [...targets.values()]) {
          const ok = (await Promise.all(t.checks.map((x) => svc.allowed(c, t.access, x)))).every(Boolean);
          if (!ok) enqueue(async () => removeTarget(t, new WireError("permission-denied", "Missing or insufficient permissions.")));
        }
      } catch (e) {
        if (codeOf(e) === "unauthenticated") return end(e);
        svc.onError(e);
      }
      if (!ended) scheduleReauth();
    }, svc.reauthIntervalMs);
    reauthTimer.unref?.();
  };
  armExpiry();
  scheduleReauth();

  const docJson = async (d: RawDoc) => svc.documentFor(c, db!, d);

  /** Whether each path still exists (removed query members: deleted vs. no longer matching), and the latest time. */
  const tombstones = async (paths: string[]): Promise<Map<string, { deleted: boolean; us: bigint }>> => {
    const out = new Map<string, { deleted: boolean; us: bigint }>();
    if (!paths.length) return out;
    const T = `${quoteIdent(db!.store.schema)}.docstore_docs`;
    const r = await db!.store.pool.query(`select path, deleted, (extract(epoch from update_time) * 1000000)::bigint as us from ${T} where path = any($1::text[])`, [paths]);
    for (const row of r.rows) out.set(row.path, { deleted: !!row.deleted, us: BigInt(row.us) });
    for (const p of paths) if (!out.has(p)) out.set(p, { deleted: true, us: 0n });
    return out;
  };

  async function addTarget(raw: any): Promise<void> {
    let id = Number(raw.targetId ?? 0);
    if (!id) {
      id = 1;
      while (targets.has(id)) id++;
    }
    if (targets.has(id)) {
      send({ targetChange: { targetChangeType: "REMOVE", targetIds: [id], cause: { code: 3, message: `Target ${id} already exists` } } });
      return;
    }
    if (targets.size >= MAX_TARGETS) {
      send({ targetChange: { targetChangeType: "REMOVE", targetIds: [id], cause: { code: 8, message: `at most ${MAX_TARGETS} targets per stream` } } });
      return;
    }
    // A target resuming from a read time (a bundle's named query, an SDK cache without a resume token): cinder keeps no
    // document history, so it answers the way it answers a windowed resume, a RESET and the full current result,
    // which leaves the client exactly in sync (documents it held that are gone are removed by the reset).
    const fromReadTime = raw.readTime !== undefined && !raw.resumeToken;
    const resumeVersion = raw.resumeToken ? parseResumeToken(raw.resumeToken) : fromReadTime ? 0 : null;
    const t: Target = { id, kind: raw.documents ? "docs" : "query", access: raw.documents ? "read" : "list", checks: [], unsubs: [], current: false, members: new Set(), version: 0, once: !!raw.once, removed: false };
    targets.set(id, t);
    try {
      if (raw.documents) {
        const names: string[] = raw.documents.documents ?? [];
        if (!names.length) throw new WireError("invalid-argument", "A documents target needs at least one document");
        t.checks = [...new Set(names.map((n) => docPathOf(db!.ref, n)))];
      } else if (raw.query) {
        const parent = parentPathOf(db!.ref, raw.query.parent);
        const { spec, findNearest } = translateQuery(parent, raw.query.structuredQuery, db!.ref);
        if (findNearest) throw new WireError("invalid-argument", "findNearest queries cannot be listened to");
        const s = spec as any;
        if (!c.admin) {
          if (s.allDescendants && !s.collectionId) throw new WireError("permission-denied", "Missing or insufficient permissions.");
          if ((s.limit ?? 0) > svc.maxResults || (s.offset ?? 0) > svc.maxResults) throw new WireError("invalid-argument", `limit is at most ${svc.maxResults}`);
        }
        t.spec = spec;
        t.checks = [spec];
      } else throw new WireError("invalid-argument", "A target needs documents or a query");
      for (const x of t.checks) {
        if (!(await svc.allowed(c, t.access, x))) {
          svc.audit({ kind: "denied", access: t.access, uid: c.uid, paths: [typeof x === "string" ? x : String((x as any).parent)], transport: c.info.transport, remoteAddress: c.info.remoteAddress });
          throw new WireError("permission-denied", "Missing or insufficient permissions.");
        }
      }
    } catch (e) {
      targets.delete(id);
      send({ targetChange: { targetChangeType: "ADD", targetIds: [id] } });
      removeTarget({ ...t, unsubs: [] }, e);
      return;
    }
    send({ targetChange: { targetChangeType: "ADD", targetIds: [id] } });
    try {
      if (t.kind === "docs") startDocs(t, resumeVersion);
      else startQuery(t, resumeVersion, fromReadTime);
    } catch (e) {
      // A query the engine refuses (Firestore's server-side validation) fails its target, not the whole stream.
      if (codeOf(e) === "internal") svc.onError(e);
      removeTarget(t, e);
    }
  }

  function markCurrent(t: Target, bound: TsJson, extra?: () => void): void {
    extra?.();
    t.current = true;
    const rt = readTime(bound);
    send({ targetChange: { targetChangeType: "CURRENT", targetIds: [t.id], resumeToken: resumeToken(t.version), readTime: rt } });
    // A target's first snapshot gets its own global snapshot right away, as the emulator does (each target is shown
    // as soon as it is current). That is safe here, unlike for a live batch: the initial bound is the read time of a
    // feed position no later than any batch not fully sent yet, and every change of such a batch is newer than it.
    send({ targetChange: { targetChangeType: "NO_CHANGE", readTime: rt } });
    if (t.once) removeTarget(t);
  }

  function startDocs(t: Target, resume: number | null): void {
    const paths = t.checks as string[];
    const initial = new Map<string, { doc: RawDoc | null; version: number }>();
    for (const p of paths) {
      const unsub = hub!.listenDoc(
        p,
        (e) => {
          const first = e.initial ? firstReadTime(e) : null;
          enqueue(async () => {
            if (t.removed) return;
            t.version = Math.max(t.version, e.version);
            if (!t.current) {
              initial.set(p, { doc: e.doc, version: e.version });
              if (initial.size < paths.length) return;
              for (const [path, x] of initial) {
                if (x.doc) {
                  t.members.add(path);
                  if (resume === null || x.doc.version > resume) send({ documentChange: { document: await docJson(x.doc), targetIds: [t.id] } });
                } else if (resume !== null) {
                  // The client may hold this document from before: tell it the document does not exist.
                  const ts = (await tombstones([path])).get(path);
                  send({ documentDelete: { document: documentName(db!.ref, path), removedTargetIds: [t.id], readTime: removedAt(ts?.us ?? 0n, e.readTime) } });
                }
              }
              // Every path's listener has delivered all it saw up to this event's feed position.
              markCurrent(t, first ? await first : e.readTime);
              return;
            }
            if (e.doc) {
              t.members.add(p);
              send({ documentChange: { document: await docJson(e.doc), targetIds: [t.id] } });
            } else {
              t.members.delete(p);
              const ts = (await tombstones([p])).get(p);
              send({ documentDelete: { document: documentName(db!.ref, p), removedTargetIds: [t.id], readTime: removedAt(ts?.us ?? 0n, e.readTime) } });
            }
            send({ targetChange: { targetChangeType: "NO_CHANGE", targetIds: [t.id], resumeToken: resumeToken(t.version) } });
            global(e.readTime);
          });
        },
        (err) => failTarget(t, err)
      );
      t.unsubs.push(unsub);
    }
  }

  function startQuery(t: Target, resume: number | null, reset = false): void {
    const spec = t.spec!;
    const bounded = (spec as any).limit != null;
    const windowed = reset || isWindowed(spec as any);
    let size = 0;
    const unsub = hub!.listenQuery(
      spec as any,
      (e) => {
        const first = e.initial ? firstReadTime(e) : null;
        enqueue(async () => {
          if (t.removed) return;
          if (!c.admin && !bounded) {
            for (const ch of e.changes) size += ch.type === "added" ? 1 : ch.type === "removed" ? -1 : 0;
            if (e.initial) size = e.docs.length;
            if (size > svc.maxResults) {
              removeTarget(t, new WireError("resource-exhausted", `the query matches more than ${svc.maxResults} documents; add a limit or a narrower filter`));
              return;
            }
          }
          const from = t.version;
          t.version = Math.max(t.version, e.version);
          if (e.initial && !t.current) {
            const docs = e.docs;
            if (resume !== null && windowed) send({ targetChange: { targetChangeType: "RESET", targetIds: [t.id] } });
            const delta = resume !== null && !windowed;
            const now = new Set(docs.map((d) => d.path));
            for (const d of docs) {
              t.members.add(d.path);
              if (!delta || d.version > resume!) send({ documentChange: { document: await docJson(d), targetIds: [t.id] } });
            }
            if (delta) {
              // Documents in scope changed after the resume point that are not in the result any more.
              const gone = await changedOutOfScope(spec, resume!, e.version, now);
              const info = await tombstones(gone);
              for (const p of gone) {
                const x = info.get(p)!;
                const rt = removedAt(x.us, e.readTime);
                if (x.deleted) send({ documentDelete: { document: documentName(db!.ref, p), removedTargetIds: [t.id], readTime: rt } });
                else send({ documentRemove: { document: documentName(db!.ref, p), removedTargetIds: [t.id], readTime: rt } });
              }
            }
            markCurrent(t, first ? await first : e.readTime, delta ? () => send({ filter: { targetId: t.id, count: docs.length } }) : undefined);
            return;
          }
          if (from >= e.version && !e.changes.length) return;
          const removed = e.changes.filter((ch) => ch.type === "removed").map((ch) => ch.doc.path);
          const info = await tombstones(removed);
          for (const ch of e.changes) {
            if (ch.type === "removed") {
              t.members.delete(ch.doc.path);
              const x = info.get(ch.doc.path)!;
              const rt = removedAt(x.us, e.readTime);
              const name = documentName(db!.ref, ch.doc.path);
              if (x.deleted) send({ documentDelete: { document: name, removedTargetIds: [t.id], readTime: rt } });
              else send({ documentRemove: { document: name, removedTargetIds: [t.id], readTime: rt } });
            } else {
              t.members.add(ch.doc.path);
              send({ documentChange: { document: await docJson(ch.doc), targetIds: [t.id] } });
            }
          }
          send({ targetChange: { targetChangeType: "NO_CHANGE", targetIds: [t.id], resumeToken: resumeToken(t.version) } });
          global(e.readTime);
        });
      },
      (err) => failTarget(t, err)
    );
    t.unsubs.push(unsub);
  }

  /** Paths in the query's scope with a version in (from, to] that are not in `now` (deleted or no longer matching). */
  async function changedOutOfScope(spec: QuerySpec, from: number, to: number, now: Set<string>): Promise<string[]> {
    const T = `${quoteIdent(db!.store.schema)}.docstore_docs`;
    const s = spec as any;
    let r;
    if (s.allDescendants) {
      const prefix = s.parent ? s.parent + "/" : "";
      r = await db!.store.pool.query(
        `select path from ${T} where coll_id = $1 and path like $2 and version > $3 and version <= $4`,
        [s.collectionId, prefix.replace(/[\\%_]/g, (m: string) => "\\" + m) + "%", from, to]
      );
    } else {
      r = await db!.store.pool.query(`select path from ${T} where parent = $1 and version > $2 and version <= $3`, [s.parent, from, to]);
    }
    return r.rows.map((x: any) => x.path as string).filter((p: string) => !now.has(p));
  }

  const pump = (async () => {
    try {
      for await (const req of reqs) {
        if (ended) break;
        if (!db) {
          db = svc.database(req.database);
          hub = svc.hubs.get(db.ref.databaseId) ?? null;
          if (!hub) throw new WireError("failed-precondition", `Listen is served for database ${[...svc.hubs.keys()].join(", ")} only`);
        } else if (req.database && req.database !== `projects/${db.ref.projectId}/databases/${db.ref.databaseId}`) {
          throw new WireError("invalid-argument", "A Listen stream serves one database");
        }
        if (req.addTarget) {
          const raw = req.addTarget;
          enqueue(() => addTarget(raw));
        } else if (req.removeTarget !== undefined) {
          const id = Number(req.removeTarget);
          enqueue(async () => {
            const t = targets.get(id);
            if (t) removeTarget(t);
          });
        }
      }
      // The client half-closed: Firestore ends the stream too.
      await chain;
      end(null);
    } catch (e) {
      end(e);
    }
  })();

  await done;
  if (authTimer) clearTimeout(authTimer);
  if (reauthTimer) clearTimeout(reauthTimer);
  void pump;
  if (endError) throw endError;
}

/** The Write stream: a handshake, then one atomic commit per request, acknowledged in order. */
export async function writeStream(svc: FirestoreService, c: Caller, reqs: AsyncIterable<any>, send: (r: any) => void): Promise<void> {
  let db: ReturnType<FirestoreService["database"]> | null = null;
  let n = 0;
  const token = () => Buffer.from(`w${++n}`).toString("base64");
  const streamId = Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString("base64url");
  for await (const req of reqs) {
    if (!db) {
      db = svc.database(req.database);
      if (req.streamId) throw new WireError("invalid-argument", "Resuming a write stream is not supported; open a new stream");
      send({ streamId, streamToken: token() });
      if (!req.writes?.length) continue;
    } else if (!req.writes?.length) continue;
    const out = await svc.commitWrites(c, db, req.writes);
    send({ streamToken: token(), ...commitJson(out) });
  }
}
