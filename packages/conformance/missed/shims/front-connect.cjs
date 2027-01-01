// Preloaded (NODE_OPTIONS=--require) into a Node suite process in its production mode: connections to Google's API
// hosts go to the local front door (google-front.mjs). TLS server names, certificates checks (NODE_EXTRA_CA_CERTS) and
// everything above the socket stay as they are. Other hosts are untouched, and guard.sb keeps them unreachable.
const net = require("node:net");
const dns = require("node:dns");
const port = Number(process.env.CINDER_FRONT_PORT);
const google = (h) => typeof h === "string" && /(^|\.)(googleapis\.com|firebaseio\.com)$|^accounts\.google\.com$/.test(h);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const list = Array.isArray(args[0]) ? args[0] : args;
  const o = list[0];
  if (o && typeof o === "object" && Number(o.port) === 443 && (google(o.host) || o.host === "127.0.0.1")) list[0] = { ...o, host: "127.0.0.1", port, lookup: undefined };
  else if (Number(o) === 443 && google(list[1])) {
    list[0] = port;
    list[1] = "127.0.0.1";
  }
  return connect.apply(this, args);
};
const lookup = dns.lookup;
dns.lookup = function (host, o, cb) {
  if (!google(host)) return lookup.apply(this, arguments);
  const done = typeof o === "function" ? o : cb;
  const all = typeof o === "object" && o?.all;
  process.nextTick(() => (all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4)));
};
const lookupP = dns.promises.lookup;
dns.promises.lookup = async function (host, o) {
  if (!google(host)) return lookupP.apply(this, arguments);
  return o?.all ? [{ address: "127.0.0.1", family: 4 }] : { address: "127.0.0.1", family: 4 };
};
