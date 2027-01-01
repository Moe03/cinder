// Harness shim (preloaded with `node --require` / mocha --require): the suite process may only open TCP connections
// to loopback addresses, so a test that hard-codes a production Google endpoint fails here with a clear error
// instead of reaching Google. It changes nothing else: every request to the Cinder server under test goes through.
"use strict";
const net = require("node:net");

const LOOPBACK = (host) => {
  if (!host) return true; // net defaults to localhost
  const h = String(host).replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1" || /^127\./.test(h) || h.endsWith(".localhost");
};

const original = net.Socket.prototype.connect;
net.Socket.prototype.connect = function connect(...args) {
  let opts = args[0];
  if (Array.isArray(opts)) opts = opts[0];
  const host = opts && typeof opts === "object" ? opts.host ?? (opts.path ? "localhost" : undefined) : typeof args[1] === "string" ? args[1] : undefined;
  if (opts && typeof opts === "object" && opts.path) return original.apply(this, args);
  if (!LOOPBACK(host)) {
    const err = Object.assign(new Error(`conformance sandbox: connection to ${host} refused (only loopback hosts are reachable)`), { code: "ECONNREFUSED", syscall: "connect", address: host });
    process.stderr.write(`[conformance sandbox] refused a connection to ${host}\n`);
    process.nextTick(() => this.destroy(err));
    return this;
  }
  return original.apply(this, args);
};
