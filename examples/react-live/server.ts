// Serves the guestbook page. The data side runs in cinder (see cinder.config.ts): the page connects
// to its WebSocket gateway, which checks every read, query and write against the rules in policy.ts.
//
//   bun server.ts                      page on http://localhost:3000, gateway expected on ws://localhost:7101
//
// PORT changes the page's port; GATEWAY_URL points the page at another gateway.

import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const port = Number(process.env.PORT || 3000);
const gatewayUrl = process.env.GATEWAY_URL || "ws://localhost:7101/docstore/ws";
const here = import.meta.dir;

// Bundle the React app once at start. A real app uses its usual bundler instead.
const build = await Bun.build({
  entrypoints: [join(here, "app.tsx")],
  target: "browser",
  conditions: ["bun"],
  define: {
    "process.env.NODE_ENV": '"development"',
    "process.env.GATEWAY_URL": JSON.stringify(gatewayUrl),
  },
});
if (!build.success) {
  for (const log of build.logs) console.error(log);
  process.exit(1);
}
const bundle = await build.outputs[0]!.text();
const html = readFileSync(join(here, "index.html"), "utf8");

const server = createServer((req, res) => {
  if (req.url === "/app.js") {
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(bundle);
  } else if (req.url === "/" || req.url?.startsWith("/?")) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
  } else {
    res.writeHead(404).end();
  }
});
server.listen(port, () => console.log(`Guestbook on http://localhost:${port} (gateway ${gatewayUrl})`));

function shutdown() {
  server.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
