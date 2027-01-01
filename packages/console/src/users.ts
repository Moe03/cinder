// Users API over @cinderdb/auth: list and search (the auth tables), and the firebase-admin calls for one user
// (getUser, updateUser, setCustomUserClaims, revokeRefreshTokens, deleteUser, createUser).

import type { Pool } from "pg";
import { ApiError } from "./data";

/** The part of @cinderdb/auth/admin's Auth the console uses (firebase-admin/auth shapes). */
export interface AuthAdminLike {
  getUser(uid: string): Promise<any>;
  createUser(p: Record<string, unknown>): Promise<any>;
  updateUser(uid: string, p: Record<string, unknown>): Promise<any>;
  deleteUser(uid: string): Promise<void>;
  setCustomUserClaims(uid: string, claims: Record<string, unknown> | null): Promise<void>;
  revokeRefreshTokens(uid: string): Promise<void>;
}

export interface UsersSource {
  admin: AuthAdminLike;
  /** The auth server's pool (its tables: "user", account, session). */
  pool: Pool;
}

function plain(rec: any): any {
  return rec && typeof rec.toJSON === "function" ? rec.toJSON() : rec;
}

function mapAuthError(e: any): never {
  const code = typeof e?.code === "string" ? e.code : "";
  if (code.startsWith("auth/")) {
    const status = code === "auth/user-not-found" ? 404 : code.endsWith("already-exists") ? 409 : 400;
    throw new ApiError(status, code, e.message ?? code);
  }
  throw e;
}

export class UsersApi {
  constructor(private readonly src: UsersSource) {}

  async count(): Promise<number> {
    const r = await this.src.pool.query(`select count(*)::bigint as n from "user"`);
    return Number(r.rows[0].n);
  }

  /** Newest first. `q` matches the uid exactly, or the start of the email or display name. */
  async list(q: string, pageSize: number, after: string | null): Promise<{ users: any[]; next: string | null; total: number }> {
    const n = Math.min(Math.max(1, pageSize || 50), 200);
    const search = q.trim();
    let cursor: { at: string; id: string } | null = null;
    if (after) {
      try {
        cursor = JSON.parse(Buffer.from(after, "base64url").toString("utf8"));
      } catch {
        throw new ApiError(400, "invalid-argument", "bad page token");
      }
    }
    const params: unknown[] = [n + 1];
    let where = "true";
    if (search) {
      params.push(search, search.toLowerCase().replace(/[\\%_]/g, "\\$&") + "%");
      where += ` and (id = $2 or lower(email) like $3 or lower(name) like $3)`;
    }
    if (cursor) {
      params.push(cursor.at, cursor.id);
      where += ` and ("createdAt", id) < ($${params.length - 1}::timestamptz, $${params.length})`;
    }
    const [page, total] = await Promise.all([
      this.src.pool.query(`select id, "createdAt" from "user" where ${where} order by "createdAt" desc, id desc limit $1`, params),
      this.src.pool.query(
        search ? `select count(*)::bigint as n from "user" where id = $1 or lower(email) like $2 or lower(name) like $2` : `select count(*)::bigint as n from "user"`,
        search ? [params[1], params[2]] : []
      ),
    ]);
    const rows = page.rows.slice(0, n);
    const settled = await Promise.allSettled(rows.map((r) => this.src.admin.getUser(r.id)));
    const users = settled.flatMap((s) => (s.status === "fulfilled" ? [plain(s.value)] : []));
    const last = rows[rows.length - 1];
    const next = page.rows.length > n && last ? Buffer.from(JSON.stringify({ at: new Date(last.createdAt).toISOString(), id: last.id })).toString("base64url") : null;
    return { users, next, total: Number(total.rows[0].n) };
  }

  async get(uid: string): Promise<any> {
    try {
      return plain(await this.src.admin.getUser(uid));
    } catch (e) {
      mapAuthError(e);
    }
  }

  async create(body: any): Promise<any> {
    const p: Record<string, unknown> = {};
    for (const k of ["uid", "email", "password", "displayName", "phoneNumber", "emailVerified", "disabled"]) if (body?.[k] !== undefined && body[k] !== "") p[k] = body[k];
    try {
      return plain(await this.src.admin.createUser(p));
    } catch (e) {
      mapAuthError(e);
    }
  }

  async update(uid: string, body: any): Promise<any> {
    const p: Record<string, unknown> = {};
    for (const k of ["email", "displayName", "phoneNumber", "photoURL", "emailVerified", "disabled", "password"]) if (body?.[k] !== undefined) p[k] = body[k];
    try {
      if (Object.keys(p).length) await this.src.admin.updateUser(uid, p);
      if (body?.customClaims !== undefined) {
        const c = body.customClaims;
        if (c !== null && (typeof c !== "object" || Array.isArray(c))) throw new ApiError(400, "invalid-argument", "customClaims must be an object or null");
        await this.src.admin.setCustomUserClaims(uid, c);
      }
      return plain(await this.src.admin.getUser(uid));
    } catch (e) {
      if (e instanceof ApiError) throw e;
      mapAuthError(e);
    }
  }

  async revoke(uid: string): Promise<void> {
    try {
      await this.src.admin.revokeRefreshTokens(uid);
    } catch (e) {
      mapAuthError(e);
    }
  }

  async delete(uid: string): Promise<void> {
    try {
      await this.src.admin.deleteUser(uid);
    } catch (e) {
      mapAuthError(e);
    }
  }
}
