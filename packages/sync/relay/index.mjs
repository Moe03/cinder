// cinder-sync relay: a Cloud Run service, one per Firestore database you copy.
// Eventarc (Firestore document.written, binary CloudEvent, protobuf body)
// -> one Pub/Sub message: data = the body bytes unchanged, attributes = the CloudEvent headers we need.
// 2xx only after Pub/Sub accepted the publish, so Eventarc retries anything that failed.
// No decoding, no state, no Firestore access, no secrets: the token comes from the metadata server for the
// service's own identity (give it roles/pubsub.publisher on the topic only). Never logs event data.
//
// Env: CINDER_RELAY_TOPIC (required) projects/<project>/topics/<topic>;
//      CINDER_RELAY_SOURCE (required outside the emulator) projects/<project>/databases/<database>: the one
//        Firestore database whose events this relay forwards. Any other POST (wrong ce-source, ce-database or
//        ce-type, no ce-id, a body over the cap) gets 400 and is never published;
//      CINDER_RELAY_MAX_BYTES body cap (default 4 MiB: a document is at most 1 MiB, an event carries two);
//      PORT (Cloud Run sets it); PUBSUB_EMULATOR_HOST for local tests only.
// Deploy it with --no-allow-unauthenticated and grant roles/run.invoker to the Eventarc trigger's service
// account only: the relay trusts whoever may call it. The consumer checks the project and database again.

import http from "node:http";

const TOPIC = process.env.CINDER_RELAY_TOPIC; // projects/<p>/topics/<t>
const NAME = process.env.K_SERVICE || "cinder-sync-relay"; // Cloud Run sets K_SERVICE to the service name
const PORT = Number(process.env.PORT || 8080);
const EMU = process.env.PUBSUB_EMULATOR_HOST; // local tests only
const ATTRS = ["ce-id", "ce-time", "ce-type", "ce-source", "ce-subject", "ce-document", "ce-database"];
const SOURCE = process.env.CINDER_RELAY_SOURCE; // projects/<p>/databases/<d>
const MAX_BYTES = Number(process.env.CINDER_RELAY_MAX_BYTES || 4 * 1024 * 1024);
if (!TOPIC) throw new Error("CINDER_RELAY_TOPIC is required");
const SOURCE_RE = /^projects\/[^/]+\/databases\/[^/]+$/;
if (SOURCE !== undefined && !SOURCE_RE.test(SOURCE)) throw new Error("CINDER_RELAY_SOURCE must be projects/<project>/databases/<database>");
if (!SOURCE && !EMU) throw new Error("CINDER_RELAY_SOURCE (projects/<project>/databases/<database>) is required");
const SOURCE_DB = SOURCE ? SOURCE.split("/")[3] : undefined;

/** Why these CloudEvent headers are not an event of the configured database, or null. */
function reject(h) {
  if (typeof h["ce-id"] !== "string" || !h["ce-id"]) return "not a CloudEvent";
  if (typeof h["ce-type"] !== "string" || !h["ce-type"].startsWith("google.cloud.firestore.document.v1.")) return "not a Firestore document event";
  if (!SOURCE) return null;
  const src = h["ce-source"];
  if (typeof src !== "string" || !(src === SOURCE || src.endsWith("/" + SOURCE))) return "ce-source is not the configured database";
  if (h["ce-database"] !== undefined && h["ce-database"] !== SOURCE_DB) return "ce-database is not the configured database";
  return null;
}

let token = "";
let tokenExp = 0;
async function accessToken() {
  if (token && Date.now() < tokenExp - 60_000) return token;
  const r = await fetch("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", { headers: { "Metadata-Flavor": "Google" } });
  if (!r.ok) throw new Error(`metadata token ${r.status}`);
  const j = await r.json();
  token = j.access_token;
  tokenExp = Date.now() + j.expires_in * 1000;
  return token;
}

let published = 0;
let failed = 0;
let rejected = 0;

http
  .createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(req.url === "/healthz" ? 200 : 404).end();
      return;
    }
    const why = reject(req.headers);
    const declared = Number(req.headers["content-length"] || 0);
    if (why || declared > MAX_BYTES) {
      rejected++;
      console.error(JSON.stringify({ severity: "WARNING", msg: "relay rejected a request", reason: why || "body too large", rejected }));
      res.writeHead(why ? 400 : 413, { connection: "close" }).end();
      req.destroy();
      return;
    }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BYTES) {
        tooLarge = true;
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("close", () => {
      if (!tooLarge || res.headersSent) return;
      rejected++;
      console.error(JSON.stringify({ severity: "WARNING", msg: "relay rejected a request", reason: "body too large", rejected }));
    });
    req.on("end", async () => {
      if (tooLarge) return;
      try {
        const body = Buffer.concat(chunks);
        const attributes = { relay_at: new Date().toISOString() };
        for (const h of ATTRS) if (typeof req.headers[h] === "string") attributes[h] = req.headers[h];
        const base = EMU ? `http://${EMU}/v1/` : "https://pubsub.googleapis.com/v1/";
        const headers = { "content-type": "application/json" };
        if (!EMU) headers.authorization = `Bearer ${await accessToken()}`;
        const r = await fetch(`${base}${TOPIC}:publish`, {
          method: "POST",
          headers,
          body: JSON.stringify({ messages: [{ data: body.toString("base64"), attributes }] }),
        });
        if (!r.ok) throw new Error(`publish ${r.status}`);
        published++;
        res.writeHead(204).end();
      } catch (e) {
        failed++;
        console.error(JSON.stringify({ severity: "ERROR", msg: "relay failed", error: String(e && e.message).slice(0, 200), published, failed }));
        res.writeHead(503).end();
      }
    });
  })
  .listen(PORT, () => console.log(JSON.stringify({ severity: "INFO", msg: `${NAME} listening`, port: PORT })));

setInterval(() => console.log(JSON.stringify({ severity: "INFO", msg: "relay counts", published, failed, rejected })), 60_000).unref();
