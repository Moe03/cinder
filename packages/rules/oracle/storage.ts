// Firebase Storage emulator as a rules oracle: set storage.rules, seed objects as the owner, then try requests as a
// user and read the verdict from the status code (403 = denied).

import { tokenPayload, unsignedJwt, type OracleAuth, type Verdict } from "./firestore";
import type { StoredObjectMetadata } from "../src/storage";

export interface SeedObject {
  size?: number;
  contentType?: string;
  metadata?: Record<string, string>;
}

export type StorageOp =
  | { kind: "upload"; path: string; size: number; contentType?: string; metadata?: Record<string, string> }
  | { kind: "read"; path: string }
  | { kind: "delete"; path: string }
  | { kind: "list"; folder: string }
  | { kind: "update"; path: string; contentType?: string; metadata?: Record<string, string> };

const BOUNDARY = "cinderRulesBoundary";

export class StorageOracle {
  constructor(
    readonly host = "127.0.0.1:19698",
    readonly projectId = "demo-rules",
    readonly bucket = "demo-rules.appspot.com"
  ) {}

  private base(): string {
    return `http://${this.host}/v0/b/${this.bucket}/o`;
  }

  private headers(auth: OracleAuth | null | "owner"): Record<string, string> {
    if (auth === "owner") return { authorization: "Bearer owner" };
    return auth ? { authorization: `Firebase ${unsignedJwt(tokenPayload(this.projectId, auth))}` } : {};
  }

  async setRules(source: string): Promise<void> {
    const r = await fetch(`http://${this.host}/internal/setRules`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rules: { files: [{ name: "storage.rules", content: source }] } }),
    });
    if (!r.ok) throw new Error(`setRules failed (${r.status}): ${await r.text()}`);
  }

  async reset(): Promise<void> {
    const r = await fetch(`http://${this.host}/internal/reset`, { method: "POST" });
    if (!r.ok) throw new Error(`reset failed: ${r.status}`);
  }

  private async upload(path: string, auth: OracleAuth | null | "owner", size: number, contentType: string, metadata?: Record<string, string>): Promise<Response> {
    const meta = JSON.stringify({ name: path, contentType, ...(metadata ? { metadata } : {}) });
    const body = `--${BOUNDARY}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n${meta}\r\n--${BOUNDARY}\r\nContent-Type: ${contentType}\r\n\r\n${"x".repeat(size)}\r\n--${BOUNDARY}--`;
    return fetch(`${this.base()}?name=${encodeURIComponent(path)}`, {
      method: "POST",
      headers: { "content-type": `multipart/related; boundary=${BOUNDARY}`, "x-goog-upload-protocol": "multipart", ...this.headers(auth) },
      body,
    });
  }

  async seed(objects: Record<string, SeedObject>): Promise<void> {
    await Promise.all(
      Object.entries(objects).map(async ([path, o]) => {
        const r = await this.upload(path, "owner", o.size ?? 1, o.contentType ?? "application/octet-stream", o.metadata);
        if (!r.ok) throw new Error(`seed ${path} failed: ${r.status} ${await r.text()}`);
      })
    );
  }

  /** Stored metadata as the owner sees it (what Cinder's getMetadata would return), or null. */
  async metadata(path: string): Promise<StoredObjectMetadata | null> {
    const r = await fetch(`${this.base()}/${encodeURIComponent(path)}`, { headers: this.headers("owner") });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`metadata ${path} failed: ${r.status}`);
    return (await r.json()) as StoredObjectMetadata;
  }

  async run(op: StorageOp, auth: OracleAuth | null): Promise<{ verdict: Verdict; status: number }> {
    let r: Response;
    switch (op.kind) {
      case "upload":
        r = await this.upload(op.path, auth, op.size, op.contentType ?? "application/octet-stream", op.metadata);
        break;
      case "read":
        r = await fetch(`${this.base()}/${encodeURIComponent(op.path)}`, { headers: this.headers(auth) });
        break;
      case "delete":
        r = await fetch(`${this.base()}/${encodeURIComponent(op.path)}`, { method: "DELETE", headers: this.headers(auth) });
        break;
      case "list": {
        const prefix = op.folder ? `${op.folder.replace(/\/+$/, "")}/` : "";
        r = await fetch(`${this.base()}?prefix=${encodeURIComponent(prefix)}&delimiter=/`, { headers: this.headers(auth) });
        break;
      }
      case "update":
        r = await fetch(`${this.base()}/${encodeURIComponent(op.path)}`, {
          method: "PATCH",
          headers: { "content-type": "application/json", ...this.headers(auth) },
          body: JSON.stringify({ ...(op.contentType ? { contentType: op.contentType } : {}), ...(op.metadata ? { metadata: op.metadata } : {}) }),
        });
        break;
    }
    await r.arrayBuffer();
    if (r.status === 403) return { verdict: "deny", status: r.status };
    if (r.ok || r.status === 404) return { verdict: "allow", status: r.status };
    throw new Error(`${op.kind} ${"path" in op ? op.path : op.folder}: unexpected status ${r.status}`);
  }
}
