// Preloaded into the nodejs-storage system tests: their first hook makes a Pub/Sub topic, a product Cinder does not
// have, before any storage test runs. This answers the topic calls (create, list, delete, IAM policy) in the suite's
// own process on a loopback port, and nothing else: tests that need real notifications still fail.
const { join } = require("node:path");
const { createRequire } = require("node:module");
const req = createRequire(join(process.cwd(), "node_modules", "@google-cloud", "pubsub", "package.json"));
const grpc = req("@grpc/grpc-js");
const raw = (service, method, fn) => ({
  path: `/${service}/${method}`,
  requestStream: false,
  responseStream: false,
  requestDeserialize: (b) => b,
  responseSerialize: (b) => b,
  handler: (call, cb) => cb(null, fn(call.request)),
});
const topics = new Map();
// Topic{name: 1} is echoed back; ListTopicsResponse{topics: 1}.
const nameOf = (b) => (b[0] === 0x0a ? b.subarray(2, 2 + b[1]).toString() : "");
const defs = [
  raw("google.pubsub.v1.Publisher", "CreateTopic", (b) => (topics.set(nameOf(b), b), b)),
  raw("google.pubsub.v1.Publisher", "DeleteTopic", (b) => (topics.delete(nameOf(b)), Buffer.alloc(0))),
  raw("google.pubsub.v1.Publisher", "ListTopics", () => Buffer.concat([...topics.values()].map((t) => Buffer.concat([Buffer.from([0x0a, t.length]), t])))),
  raw("google.iam.v1.IAMPolicy", "SetIamPolicy", () => Buffer.alloc(0)),
  raw("google.iam.v1.IAMPolicy", "GetIamPolicy", () => Buffer.alloc(0)),
];
const server = new grpc.Server();
for (const d of defs) server.addService({ [d.path]: d }, { [d.path]: d.handler });
server.bindAsync(process.env.PUBSUB_EMULATOR_HOST, grpc.ServerCredentials.createInsecure(), (e) => e && console.error("pubsub stub", e));
