// Local stand-in for Eventarc, between the Firestore emulator and the real cinder-sync relay.
//
// In production: Firestore -> Eventarc -> relay (packages/sync/relay, Cloud Run) -> Pub/Sub -> cinder-sync consumer.
// Here:          Firestore emulator -> this process -> the same relay (node relay/index.mjs) -> Pub/Sub emulator -> consumer.
//
// The emulator already sends real binary CloudEvents (google.cloud.firestore.document.v1.written, protobuf
// DocumentEventData) to the "functions emulator" address it was started with. Two things differ from Eventarc,
// and this process fixes exactly those before forwarding to the relay unchanged otherwise:
//   1. the body is the protobuf as base64 text, not the raw bytes Eventarc sends;
//   2. ce-time has whole seconds only. For a delete that is the event's source time, so a delete within the same
//      second as the document's last update would look older than that update (and be dead-lettered by the
//      decoder). The true commit time lies in [ce-time, ce-time + 1 s) and after the old document's update_time,
//      so max(ce-time, old update_time + 1 us) is a lower bound that keeps the order of every later write intact.
// A failed forward is retried here (the emulator does not retry), so no event is dropped while the relay runs.
//
// Env: EVENTARC_PORT (listen), RELAY_URL (http://127.0.0.1:<relay port>/).

import { ProtoReader, WIRE_BYTES, WIRE_VARINT } from "@cinderdb/backfill/protobuf";

const PORT = Number(process.env.EVENTARC_PORT ?? 8473);
const RELAY = process.env.RELAY_URL ?? "http://127.0.0.1:8474/";
let received = 0;
let forwarded = 0;
let retries = 0;
let deletesAdjusted = 0;
let maxAgeMs = 0; // how late events arrive from the emulator (now - ce-time, ce-time has whole seconds)

/** update_time (microseconds) of DocumentEventData.old_value, when there is one. */
function oldUpdateMicros(bytes: Uint8Array): { hasValue: boolean; oldUpdate: number | null } {
  const r = new ProtoReader(bytes);
  let hasValue = false;
  let oldUpdate: number | null = null;
  while (!r.eof()) {
    const tag = r.varint();
    const f = tag >>> 3;
    const w = tag & 7;
    if (f === 1 && w === WIRE_BYTES) {
      hasValue = true;
      r.span();
    } else if (f === 2 && w === WIRE_BYTES) {
      const [s, e] = r.span();
      const doc = new ProtoReader(r.buf, s, e);
      while (!doc.eof()) {
        const t2 = doc.varint();
        if (t2 >>> 3 === 4 && (t2 & 7) === WIRE_BYTES) {
          const [ts, te] = doc.span();
          const t = new ProtoReader(doc.buf, ts, te);
          let sec = 0;
          let nanos = 0;
          while (!t.eof()) {
            const t3 = t.varint();
            if (t3 >>> 3 === 1 && (t3 & 7) === WIRE_VARINT) sec = Number(t.int64());
            else if (t3 >>> 3 === 2 && (t3 & 7) === WIRE_VARINT) nanos = Number(t.int64());
            else t.skip(t3 & 7, t3 >>> 3);
          }
          oldUpdate = sec * 1e6 + Math.floor(nanos / 1000);
        } else doc.skip(t2 & 7, t2 >>> 3);
      }
    } else r.skip(w, f);
  }
  return { hasValue, oldUpdate };
}

function rfc3339(us: number): string {
  const s = Math.floor(us / 1e6);
  return `${new Date(s * 1000).toISOString().slice(0, 19)}.${String(us % 1e6).padStart(6, "0")}Z`;
}

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/stats") return Response.json({ received, forwarded, retries, deletesAdjusted, maxAgeMs });
    if (req.method !== "POST") return new Response(null, { status: 404 });
    received++;
    const text = (await req.text()).trim();
    const body = Uint8Array.from(Buffer.from(text, "base64"));
    const headers: Record<string, string> = { "content-type": "application/protobuf" };
    req.headers.forEach((v, k) => {
      if (k.startsWith("ce-")) headers[k] = v;
    });
    if (headers["ce-time"]) maxAgeMs = Math.max(maxAgeMs, Date.now() - Date.parse(headers["ce-time"]) - 1000);
    const { hasValue, oldUpdate } = oldUpdateMicros(body);
    if (!hasValue && headers["ce-time"]) {
      const ce = Date.parse(headers["ce-time"]) * 1000;
      if (oldUpdate !== null && oldUpdate >= ce) {
        headers["ce-time"] = rfc3339(oldUpdate + 1);
        deletesAdjusted++;
      }
    }
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await fetch(RELAY, { method: "POST", headers, body });
        if (r.ok) break;
        throw new Error(`relay ${r.status}`);
      } catch (e) {
        retries++;
        if (attempt > 50) {
          console.error(JSON.stringify({ msg: "giving up on an event", id: headers["ce-id"], error: String(e) }));
          return new Response(null, { status: 503 });
        }
        await Bun.sleep(Math.min(1000, 50 * 2 ** attempt));
      }
    }
    forwarded++;
    return new Response(null, { status: 204 });
  },
});
console.log(JSON.stringify({ msg: "eventarc stand-in listening", port: PORT, relay: RELAY }));
