// A local stand-in for the names of Google's APIs, so a suite's own production mode (no emulator variables) runs
// against Cinder without editing a test:
//
//  - an HTTP CONNECT proxy (HTTPS_PROXY / grpc_proxy) that accepts only the hosts in ROUTES and refuses every other;
//  - a TLS server with a certificate of a throwaway CA made here (trusted only by the suite process, through
//    NODE_EXTRA_CA_CERTS, GRPC_DEFAULT_SSL_ROOTS_FILE_PATH or REQUESTS_CA_BUNDLE), which hands the plain bytes to
//    Cinder. Chromium reaches it with --host-resolver-rules (shims/vitest.wrap.mjs), Node with
//    shims/front-connect.cjs;
//  - oauth2.googleapis.com/token, which gives any service account the token "owner" (the dev stack's admin).
//
// Runs under guard.sb like everything else: it can only ever forward to this machine.
//   node google-front.mjs <dir for the certificates> <proxy port> <tls port> <json: {firestore, auth, storage, database, functions}>
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import { join } from "node:path";

const [dir, proxyPort, tlsPort, json] = process.argv.slice(2);
const ports = JSON.parse(json);
const RAW = { "firestore.googleapis.com": ports.firestore };
const STORAGE = ["storage.googleapis.com", "firebasestorage.googleapis.com"];
// The Identity Toolkit hosts: Cinder serves them on one port, with the host as the first path segment (as the emulator).
const PREFIXED = { "identitytoolkit.googleapis.com": ports.auth, "securetoken.googleapis.com": ports.auth, "www.googleapis.com": ports.auth };
const LOCAL = ["oauth2.googleapis.com", "accounts.google.com"];
// Answered by nobody in Cinder: a 404 says so to the suite (and the run shows it).
const ABSENT = ["firebaserules.googleapis.com", "cloudtasks.googleapis.com", "iamcredentials.googleapis.com", "firebaseappcheck.googleapis.com"];
const isDatabase = (h) => /\.firebaseio\.com$/.test(h);
const known = (h) => h in RAW || STORAGE.includes(h) || h in PREFIXED || LOCAL.includes(h) || ABSENT.includes(h) || isDatabase(h);

mkdirSync(dir, { recursive: true });
const f = (n) => join(dir, n);
if (!existsSync(f("server.crt"))) {
  const ssl = (...a) => execFileSync("openssl", a, { stdio: "pipe" });
  writeFileSync(f("ca.cnf"), "[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=Cinder conformance throwaway CA\n[v3]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n");
  ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", f("ca.key"), "-out", f("ca.crt"), "-days", "30", "-config", f("ca.cnf"));
  ssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", f("server.key"), "-out", f("server.csr"), "-subj", "/CN=googleapis.com");
  writeFileSync(f("san.cnf"), "basicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:*.googleapis.com,DNS:accounts.google.com,DNS:*.firebaseio.com\nauthorityKeyIdentifier=keyid\n");
  ssl("x509", "-req", "-in", f("server.csr"), "-CA", f("ca.crt"), "-CAkey", f("ca.key"), "-CAcreateserial", "-out", f("server.crt"), "-days", "30", "-extfile", f("san.cnf"));
}

const send = (res, status, body) => res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" }).end(JSON.stringify(body));

const api = http.createServer((req, res) => {
  const host = String(req.headers.host ?? "").split(":")[0];
  // www.googleapis.com/oauth2/v4/token is the older address of the same token endpoint.
  if (LOCAL.includes(host) || (host === "www.googleapis.com" && req.url.startsWith("/oauth2/v4/token"))) {
    req.resume();
    if (req.method === "POST") return send(res, 200, { access_token: "owner", expires_in: 3600, token_type: "Bearer", scope: "https://www.googleapis.com/auth/cloud-platform" });
    return send(res, 404, { error: "not_found" });
  }
  if (ABSENT.includes(host)) {
    req.resume();
    return send(res, 404, { error: { code: 404, status: "NOT_FOUND", message: `Cinder does not serve ${host}` } });
  }
  const port = isDatabase(host) ? ports.database : STORAGE.includes(host) ? ports.storage : PREFIXED[host];
  const headers = { ...req.headers };
  let path = req.url;
  if (host in PREFIXED) path = `/${host}${req.url}`;
  else if (isDatabase(host)) {
    // The database emulator names the instance with ?ns=.
    const u = new URL(req.url, "http://x");
    if (!u.searchParams.has("ns")) u.searchParams.set("ns", host.split(".")[0]);
    path = u.pathname + u.search;
  }
  const up = http.request({ host: "127.0.0.1", port, method: req.method, path, headers }, (r) => {
    // Cinder sees plain HTTP behind this TLS terminator, so its links say http://. A deployment sets
    // CINDER_WIRE_PUBLIC_URL for that; the dev stack has no such setting, so the scheme is put right here.
    const https = (s) => s.replaceAll(`http://${host}/`, `https://${host}/`);
    const h = { ...r.headers };
    if (h.location) h.location = https(h.location);
    const media = /[?&]alt=media/.test(req.url) || req.url.startsWith("/download/");
    if (!STORAGE.includes(host) || media || req.method === "HEAD" || !/^application\/json/.test(h["content-type"] ?? "")) {
      res.writeHead(r.statusCode, h);
      return r.pipe(res);
    }
    const chunks = [];
    r.on("data", (c) => chunks.push(c));
    r.on("end", () => {
      const body = Buffer.from(https(Buffer.concat(chunks).toString("utf8")));
      delete h["transfer-encoding"];
      res.writeHead(r.statusCode, { ...h, "content-length": body.length }).end(body);
    });
  });
  up.on("error", (e) => (res.headersSent ? res.destroy() : send(res, 502, { error: { code: 502, message: String(e) } })));
  req.pipe(up);
});

const seen = new Map();
const server = tls.createServer({ key: readFileSync(f("server.key")), cert: readFileSync(f("server.crt")), ALPNCallback: ({ servername, protocols }) => (servername === "firestore.googleapis.com" && protocols.includes("h2") ? "h2" : protocols.includes("http/1.1") ? "http/1.1" : undefined) }, (s) => {
  const host = s.servername || "";
  seen.set(host, (seen.get(host) ?? 0) + 1);
  s.on("error", () => {});
  if (!(host in RAW)) return known(host) ? api.emit("connection", s) : s.destroy();
  const up = net.connect(RAW[host], "127.0.0.1");
  up.on("error", () => s.destroy());
  s.on("close", () => up.destroy());
  up.on("close", () => s.destroy());
  s.pipe(up).pipe(s);
});
server.on("tlsClientError", (e, s) => console.log(`tls error ${s.servername ?? ""} ${e.message}`));

const proxy = http.createServer((req, res) => {
  console.log(`refused ${req.method} ${req.url}`);
  res.writeHead(403).end();
});
const onConnect = (req, sock, head) => {
  const [host, port] = req.url.split(":");
  sock.on("error", () => {});
  const local = ["localhost", "127.0.0.1"].includes(host);
  if (!local && !(known(host) && port === "443")) {
    console.log(`refused CONNECT ${req.url}`);
    return sock.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  }
  const up = net.connect(local ? Number(port) : Number(tlsPort), "127.0.0.1", () => {
    sock.write("HTTP/1.1 200 Connection established\r\n\r\n");
    if (head.length) up.write(head);
    sock.pipe(up).pipe(sock);
  });
  up.on("error", () => sock.destroy());
  sock.on("close", () => up.destroy());
  up.on("close", () => sock.destroy());
};
proxy.on("connect", onConnect);
// The same proxy on both loopback addresses: gRPC's C core opens IPv4 addresses as IPv4-mapped IPv6 sockets, which
// guard.sb does not see as this machine, so Python reaches it as [::1].
const proxy4 = http.createServer((_req, res) => res.writeHead(403).end()).on("connect", onConnect);
server.listen(Number(tlsPort), "127.0.0.1", () => proxy.listen(Number(proxyPort), "::1", () => proxy4.listen(Number(proxyPort), "127.0.0.1", () => console.log("front ready"))));
process.on("SIGINT", () => {
  console.log("hosts: " + JSON.stringify(Object.fromEntries(seen)));
  process.exit(0);
});
