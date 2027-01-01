// Express-compatible request and response objects for onRequest handlers, built on node:http.
//
// Cloud Functions hands an HTTPS function Express's req/res with the body already parsed (Functions Framework):
// `req.body` by content type, `req.rawBody` as a Buffer, and `req._body = true` so an Express app passed as the
// handler (`onRequest(app)`) does not parse it again. The helpers live on prototype objects, not on the instances,
// so an Express app that swaps in its own prototypes (app.handle does) gets its own methods, not ours.

import { IncomingMessage, ServerResponse, STATUS_CODES } from "node:http";

export interface Request extends IncomingMessage {
  body: any;
  rawBody: Buffer;
  /** Parsed query string; repeated keys become arrays. */
  readonly query: Record<string, string | string[]>;
  /** The URL path relative to the function (the function name prefix removed). */
  readonly path: string;
  originalUrl: string;
  readonly hostname: string;
  readonly protocol: string;
  readonly ip: string | undefined;
  readonly secure: boolean;
  get(name: string): string | undefined;
  header(name: string): string | undefined;
  is(type: string): string | false;
  [k: string]: any;
}

export interface Response extends ServerResponse {
  status(code: number): this;
  sendStatus(code: number): this;
  set(field: string | Record<string, string | string[]>, value?: string | string[]): this;
  header(field: string | Record<string, string | string[]>, value?: string | string[]): this;
  get(field: string): string | undefined;
  type(type: string): this;
  contentType(type: string): this;
  append(field: string, value: string | string[]): this;
  location(url: string): this;
  redirect(url: string): void;
  redirect(status: number, url: string): void;
  send(body?: unknown): this;
  json(body?: unknown): this;
  vary(field: string): this;
  locals: Record<string, unknown>;
  [k: string]: any;
}

const MIME: Record<string, string> = {
  json: "application/json",
  html: "text/html",
  text: "text/plain",
  txt: "text/plain",
  xml: "application/xml",
  js: "text/javascript",
  css: "text/css",
  bin: "application/octet-stream",
  form: "application/x-www-form-urlencoded",
  urlencoded: "application/x-www-form-urlencoded",
};

function mimeOf(type: string): string {
  return type.includes("/") ? type : MIME[type.replace(/^\./, "")] ?? "application/octet-stream";
}

function withCharset(type: string): string {
  return /^(text\/|application\/(json|javascript|xml))/.test(type) && !/charset=/i.test(type) ? `${type}; charset=utf-8` : type;
}

export function parseQuery(search: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of new URLSearchParams(search)) {
    const cur = out[k];
    if (cur === undefined) out[k] = v;
    else if (Array.isArray(cur)) cur.push(v);
    else out[k] = [cur, v];
  }
  return out;
}

const RequestProto: object = Object.create(IncomingMessage.prototype, {
  query: {
    configurable: true,
    get(this: Request) {
      const u = this.url ?? "/";
      const i = u.indexOf("?");
      return parseQuery(i < 0 ? "" : u.slice(i + 1));
    },
  },
  path: {
    configurable: true,
    get(this: Request) {
      const u = this.url ?? "/";
      const i = u.indexOf("?");
      return (i < 0 ? u : u.slice(0, i)) || "/";
    },
  },
  hostname: {
    configurable: true,
    get(this: Request) {
      const h = String(this.headers["x-forwarded-host"] ?? this.headers.host ?? "").split(",")[0]!.trim();
      return h.replace(/:\d+$/, "");
    },
  },
  protocol: {
    configurable: true,
    get(this: Request) {
      const p = String(this.headers["x-forwarded-proto"] ?? "").split(",")[0]!.trim();
      return p || ((this.socket as any)?.encrypted ? "https" : "http");
    },
  },
  secure: {
    configurable: true,
    get(this: Request) {
      return this.protocol === "https";
    },
  },
  ip: {
    configurable: true,
    get(this: Request) {
      return this.socket?.remoteAddress;
    },
  },
  get: {
    configurable: true,
    writable: true,
    value(this: Request, name: string) {
      const n = name.toLowerCase();
      const v = n === "referer" || n === "referrer" ? this.headers.referer ?? this.headers.referrer : this.headers[n];
      return Array.isArray(v) ? v.join(", ") : v;
    },
  },
  header: {
    configurable: true,
    writable: true,
    value(this: Request, name: string) {
      return this.get(name);
    },
  },
  is: {
    configurable: true,
    writable: true,
    value(this: Request, type: string) {
      const ct = String(this.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
      if (!ct) return false;
      const want = mimeOf(type).toLowerCase();
      if (want.endsWith("/*")) return ct.startsWith(want.slice(0, -1)) ? ct : false;
      return ct === want ? ct : false;
    },
  },
});

const ResponseProto: object = Object.create(ServerResponse.prototype, {
  status: {
    configurable: true,
    writable: true,
    value(this: Response, code: number) {
      this.statusCode = code;
      return this;
    },
  },
  set: {
    configurable: true,
    writable: true,
    value(this: Response, field: string | Record<string, string | string[]>, value?: string | string[]) {
      if (typeof field === "object") {
        for (const [k, v] of Object.entries(field)) this.set(k, v);
        return this;
      }
      let v = value as string | string[];
      if (field.toLowerCase() === "content-type" && typeof v === "string") v = withCharset(mimeOf(v));
      this.setHeader(field, v);
      return this;
    },
  },
  header: {
    configurable: true,
    writable: true,
    value(this: Response, field: any, value?: any) {
      return this.set(field, value);
    },
  },
  get: {
    configurable: true,
    writable: true,
    value(this: Response, field: string) {
      const v = this.getHeader(field);
      return v === undefined ? undefined : Array.isArray(v) ? v.join(", ") : String(v);
    },
  },
  type: {
    configurable: true,
    writable: true,
    value(this: Response, type: string) {
      return this.set("Content-Type", type);
    },
  },
  contentType: {
    configurable: true,
    writable: true,
    value(this: Response, type: string) {
      return this.set("Content-Type", type);
    },
  },
  append: {
    configurable: true,
    writable: true,
    value(this: Response, field: string, value: string | string[]) {
      const prev = this.getHeader(field);
      const add = Array.isArray(value) ? value : [value];
      const next = prev === undefined ? add : [...(Array.isArray(prev) ? prev : [String(prev)]), ...add];
      this.setHeader(field, next.length === 1 ? next[0]! : next);
      return this;
    },
  },
  vary: {
    configurable: true,
    writable: true,
    value(this: Response, field: string) {
      const prev = String(this.getHeader("Vary") ?? "");
      const parts = prev ? prev.split(/\s*,\s*/) : [];
      if (!parts.some((p) => p.toLowerCase() === field.toLowerCase())) parts.push(field);
      this.setHeader("Vary", parts.join(", "));
      return this;
    },
  },
  location: {
    configurable: true,
    writable: true,
    value(this: Response, url: string) {
      this.setHeader("Location", url);
      return this;
    },
  },
  redirect: {
    configurable: true,
    writable: true,
    value(this: Response, a: number | string, b?: string) {
      const status = typeof a === "number" ? a : 302;
      const url = typeof a === "number" ? b! : a;
      this.statusCode = status;
      this.setHeader("Location", url);
      this.setHeader("Content-Type", "text/plain; charset=utf-8");
      this.end(`${STATUS_CODES[status] ?? "Found"}. Redirecting to ${url}`);
    },
  },
  send: {
    configurable: true,
    writable: true,
    value(this: Response, body?: unknown) {
      if (body === undefined || body === null) {
        this.end();
        return this;
      }
      if (typeof body === "number" && arguments.length === 1 && !this.hasHeader("Content-Type")) {
        // Express 4 deprecated send(status); treat it like sendStatus for ported code.
        return this.sendStatus(body);
      }
      if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
        if (!this.hasHeader("Content-Type")) this.setHeader("Content-Type", "application/octet-stream");
        const buf = Buffer.from(body as Uint8Array);
        this.setHeader("Content-Length", buf.length);
        this.end(this.req?.method === "HEAD" ? undefined : buf);
        return this;
      }
      if (typeof body === "object" || typeof body === "boolean" || typeof body === "number") return this.json(body);
      const text = String(body);
      if (!this.hasHeader("Content-Type")) this.setHeader("Content-Type", "text/html; charset=utf-8");
      this.setHeader("Content-Length", Buffer.byteLength(text));
      this.end(this.req?.method === "HEAD" ? undefined : text);
      return this;
    },
  },
  json: {
    configurable: true,
    writable: true,
    value(this: Response, body?: unknown) {
      const text = JSON.stringify(body === undefined ? null : body);
      if (!this.hasHeader("Content-Type")) this.setHeader("Content-Type", "application/json; charset=utf-8");
      this.setHeader("Content-Length", Buffer.byteLength(text));
      this.end(this.req?.method === "HEAD" ? undefined : text);
      return this;
    },
  },
  sendStatus: {
    configurable: true,
    writable: true,
    value(this: Response, code: number) {
      this.statusCode = code;
      const text = STATUS_CODES[code] ?? String(code);
      this.setHeader("Content-Type", "text/plain; charset=utf-8");
      this.setHeader("Content-Length", Buffer.byteLength(text));
      this.end(text);
      return this;
    },
  },
});

export class BodyError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

/** Reads the whole body, refusing more than `limit` bytes. */
export async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"] ?? NaN);
  if (Number.isFinite(declared) && declared > limit) throw new BodyError(413, "request entity too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += b.length;
    if (size > limit) throw new BodyError(413, "request entity too large");
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

/** Parses the body the way the Functions Framework does, by content type. */
export function parseBody(contentType: string | undefined, raw: Buffer): unknown {
  const ct = String(contentType ?? "").split(";")[0]!.trim().toLowerCase();
  if (!raw.length) return ct === "application/json" || ct.endsWith("+json") ? undefined : ct.startsWith("text/") ? "" : {};
  if (ct === "application/json" || ct.endsWith("+json")) {
    try {
      return JSON.parse(raw.toString("utf8"));
    } catch {
      throw new BodyError(400, "invalid JSON body");
    }
  }
  if (ct === "application/x-www-form-urlencoded") return parseQuery(raw.toString("utf8"));
  if (ct.startsWith("text/")) return raw.toString("utf8");
  return raw;
}

/**
 * Turns node:http objects into the Express-shaped ones (in place) and reads and parses the body.
 * `basePath` is removed from `req.url` (Cloud Functions gives a function the path after its name).
 */
export async function adapt(
  req: IncomingMessage,
  res: ServerResponse,
  opts: { basePath?: string; bodyLimit: number }
): Promise<{ req: Request; res: Response }> {
  const r = req as Request;
  const s = res as Response;
  Object.setPrototypeOf(r, RequestProto);
  Object.setPrototypeOf(s, ResponseProto);
  r.originalUrl = req.url ?? "/";
  if (opts.basePath) {
    const u = req.url ?? "/";
    const rest = u.slice(opts.basePath.length);
    r.url = rest.startsWith("/") ? rest : rest.startsWith("?") || rest === "" ? "/" + rest : "/" + rest;
  }
  (s as any).locals = {};
  (s as any).req = r;
  const raw = req.method === "GET" || req.method === "HEAD" ? Buffer.alloc(0) : await readBody(req, opts.bodyLimit);
  r.rawBody = raw;
  r.body = parseBody(req.headers["content-type"], raw);
  (r as any)._body = true;
  return { req: r, res: s };
}
