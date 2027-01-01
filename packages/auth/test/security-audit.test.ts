// End to end through the real Better Auth server (throwaway local database): the audit events each auth flow produces.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { authAuditAction, jsonLineAuditLogger, type AuditEvent } from "../src/audit";
import { api, startHarness, type Harness } from "./helpers";

let h: Harness;
const events: AuditEvent[] = [];
const lines: string[] = [];
const lineLogger = jsonLineAuditLogger((l) => lines.push(l));

beforeAll(async () => {
  h = await startHarness({
    audit: (ev) => {
      events.push(ev);
      lineLogger(ev);
    },
  });
});
afterAll(async () => {
  await h?.close();
});
beforeEach(() => {
  events.length = 0;
  lines.length = 0;
});

const XFF = { "x-forwarded-for": "198.51.100.7", "user-agent": "audit-test" };
type Row = AuditEvent & { actor_type: string; actor_id: string | null | undefined; target_id: string | null | undefined; user_agent: string | null | undefined };
async function recorded(): Promise<Row[]> {
  await Bun.sleep(5);
  return events.map((e) => ({ ...e, actor_type: e.actorType, actor_id: e.actorId, target_id: e.targetId, user_agent: e.userAgent }));
}

describe("audit events", () => {
  test("path mapping", () => {
    expect(authAuditAction("/sign-in/email")).toBe("auth.sign_in");
    expect(authAuditAction("/callback/:id")).toBe("auth.sign_in");
    expect(authAuditAction("/revoke-sessions")).toBe("auth.session_revoke");
    expect(authAuditAction("/change-password")).toBe("auth.password_change");
    expect(authAuditAction("/get-session")).toBeNull();
    expect(authAuditAction("/jwks")).toBeNull();
  });

  test("sign-up, sign-in success and failure, sign-out, password change, revoke", async () => {
    const up = await api(h, "/sign-up/email", { body: { email: "audit@example.com", password: "audit-pass-1", name: "A" }, headers: XFF });
    expect(up.res.status).toBe(200);
    const uid = up.json.user.id;
    const bad = await api(h, "/sign-in/email", { body: { email: "Audit@Example.com", password: "wrong-pass-1" }, headers: XFF });
    expect(bad.res.status).toBe(401);
    const ok = await api(h, "/sign-in/email", { body: { email: "audit@example.com", password: "audit-pass-1" }, headers: XFF });
    const token = ok.token!;
    await api(h, "/change-password", { body: { currentPassword: "audit-pass-1", newPassword: "audit-pass-2" }, token, headers: XFF });
    await api(h, "/revoke-other-sessions", { body: {}, token, headers: XFF });
    // A fresh session for the sign-out (the password change may rotate the first one).
    const again = await api(h, "/sign-in/email", { body: { email: "audit@example.com", password: "audit-pass-2" }, headers: XFF });
    await api(h, "/sign-out", { body: {}, token: again.token!, headers: XFF });

    const got = await recorded();
    const brief = got.map((r) => `${r.action}:${r.outcome}:${r.actor_type}:${r.actor_id}`);
    expect(brief).toContain(`auth.sign_up:success:user:${uid}`);
    expect(brief).toContain("auth.sign_in_failed:denied:anonymous:audit@example.com");
    expect(brief).toContain(`auth.sign_in:success:user:${uid}`);
    expect(brief).toContain(`auth.password_change:success:user:${uid}`);
    expect(brief).toContain(`auth.session_revoke:success:user:${uid}`);
    expect(brief).toContain(`auth.sign_out:success:user:${uid}`);
    const failed = got.find((r) => r.action === "auth.sign_in_failed")!;
    expect(failed.ip).toBe("198.51.100.7");
    expect(failed.user_agent).toBe("audit-test");
    expect(failed.reason).toBe("INVALID_EMAIL_OR_PASSWORD");
    // Never a password, session token or cookie, in the rows or the stdout lines.
    const all = JSON.stringify(got) + lines.join("\n");
    for (const s of ["audit-pass-1", "audit-pass-2", "wrong-pass-1", token]) expect(all).not.toContain(s);
  });

  test("admin surface: custom tokens, revocation, password and claims changes (names only)", async () => {
    const u = await h.admin.createUser({ email: "adm@example.com", password: "adm-pass-1" });
    const tok = await h.admin.createCustomToken(u.uid, { role: "x" });
    await h.admin.updateUser(u.uid, { password: "adm-pass-2" });
    await h.admin.setCustomUserClaims(u.uid, { admin: true });
    await h.admin.revokeRefreshTokens(u.uid);
    const got = await recorded();
    const brief = got.map((r) => `${r.action}:${r.target_id}`);
    expect(brief).toEqual([
      `auth.admin_user_create:${u.uid}`,
      `auth.custom_token_issued:${u.uid}`,
      `auth.admin_password_change:${u.uid}`,
      `auth.admin_claims_set:${u.uid}`,
      `auth.session_revoke:${u.uid}`,
    ]);
    expect(got[1].meta).toEqual({ claimKeys: ["role"] });
    const all = JSON.stringify(got) + lines.join("\n");
    for (const s of ["adm-pass-1", "adm-pass-2", tok]) expect(all).not.toContain(s);
  });
});
