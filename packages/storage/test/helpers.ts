import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FsAdapter } from "../src/adapters/fs";

export const TEST_CAP_SECRET = "synthetic-capability-secret-0123456789abcdef";
export const TEST_UPLOAD_SECRET = "synthetic-upload-token-secret-0123456789abcdef";
export const TEST_DOWNLOAD_SECRET = "synthetic-download-token-secret-0123456789abcd";

export const text = (b: Uint8Array) => new TextDecoder().decode(b);

export function tmpDir(label = "cinder-storage-"): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), label));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * A static file server over an fs adapter root (what a CDN in front of the backend would be), on 127.0.0.1.
 * Serves `{root}/objects/<key>` at `/<key>`.
 */
export function serveFsAdapter(adapter: FsAdapter): { origin: string; stop: () => void } {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      let key: string;
      try {
        key = url.pathname
          .slice(1)
          .split("/")
          .map((s) => decodeURIComponent(s))
          .join("/");
        const got = await adapter.get(key);
        if (!got) return new Response("Not found", { status: 404 });
        const headers: Record<string, string> = { "content-type": got.info.contentType ?? "application/octet-stream" };
        if (got.info.contentDisposition) headers["content-disposition"] = got.info.contentDisposition;
        return new Response(got.body as BodyInit, { headers });
      } catch {
        return new Response("Bad request", { status: 400 });
      }
    },
  });
  return { origin: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/** Keys of an fs adapter's objects below a folder, sorted. */
export async function keysUnder(adapter: { list: FsAdapter["list"] }, prefix = ""): Promise<string[]> {
  return (await adapter.list({ prefix })).items.map((i) => i.key);
}
