import { useEffect, useState } from "react";
import { api, get } from "../api";
import { Topbar } from "../app";
import { Confirm, ErrorBox, fmtAgo, fmtDate, Icon, Loading, Menu, Modal, useToast } from "../components";

interface User {
  uid: string;
  email?: string;
  emailVerified?: boolean;
  displayName?: string;
  phoneNumber?: string;
  photoURL?: string;
  disabled?: boolean;
  customClaims?: Record<string, unknown>;
  providerData?: Array<{ providerId: string }>;
  metadata?: { creationTime?: string; lastSignInTime?: string; lastRefreshTime?: string };
}

const PALETTE = ["#e2542b", "#2457c5", "#137a4b", "#6c3fc5", "#a35c00", "#0f7c8c", "#b4306d"];
function Avatar({ u }: { u: User }) {
  const label = (u.displayName || u.email || u.phoneNumber || u.uid).trim();
  let h = 0;
  for (const c of u.uid) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return (
    <span className="avatar" style={{ background: PALETTE[h % PALETTE.length] }}>
      {label.slice(0, 1).toUpperCase()}
    </span>
  );
}

const PROVIDER_LABEL: Record<string, string> = { password: "Email", "google.com": "Google", "github.com": "GitHub", "apple.com": "Apple", phone: "Phone", anonymous: "Anonymous", "microsoft.com": "Microsoft", "facebook.com": "Facebook" };

function ClaimsDialog({ user, onClose, onSaved }: { user: User; onClose: () => void; onSaved: () => void }) {
  const [text, setText] = useState(JSON.stringify(user.customClaims ?? {}, null, 2));
  const [err, setErr] = useState<string | null>(null);
  const toast = useToast();
  return (
    <Modal
      title="Custom claims"
      sub={<>Added to this user's ID tokens on their next refresh. Your rules read them as <code>request.auth.token</code>.</>}
      onClose={onClose}
      foot={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            onClick={async () => {
              setErr(null);
              let claims: unknown;
              try {
                claims = text.trim() ? JSON.parse(text) : null;
              } catch {
                setErr("Claims must be a JSON object.");
                return;
              }
              try {
                await api("PATCH", `/users/${encodeURIComponent(user.uid)}`, { body: { customClaims: claims } });
                toast("Claims saved");
                onSaved();
                onClose();
              } catch (e) {
                setErr((e as Error).message);
              }
            }}
          >
            Save
          </button>
        </>
      }
    >
      <textarea className="input" rows={10} value={text} onChange={(e) => setText(e.target.value)} aria-label="Custom claims JSON" />
      {err && <div className="error-box">{err}</div>}
    </Modal>
  );
}

function AddUserDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setName] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const toast = useToast();
  return (
    <Modal
      title="Add user"
      sub="Creates an email and password account, as the Firebase console does."
      size="narrow"
      onClose={onClose}
      foot={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            onClick={async () => {
              setErr(null);
              try {
                await api("POST", "/users", { body: { email, password, displayName } });
                toast("User added");
                onSaved();
                onClose();
              } catch (e) {
                setErr((e as Error).message);
              }
            }}
          >
            Add user
          </button>
        </>
      }
    >
      <div className="field">
        <label htmlFor="nu-email">Email</label>
        <input id="nu-email" className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
      </div>
      <div className="field">
        <label htmlFor="nu-pass">Password</label>
        <input id="nu-pass" className="input" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
      </div>
      <div className="field">
        <label htmlFor="nu-name">Display name (optional)</label>
        <input id="nu-name" className="input" value={displayName} onChange={(e) => setName(e.target.value)} />
      </div>
      {err && <div className="error-box">{err}</div>}
    </Modal>
  );
}

export function UsersPage() {
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [users, setUsers] = useState<User[]>([]);
  const [total, setTotal] = useState(0);
  const [next, setNext] = useState<string | null>(null);
  const [err, setErr] = useState<Error | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const [dialog, setDialog] = useState<{ kind: "claims" | "delete" | "revoke" | "add"; user?: User } | null>(null);
  const toast = useToast();

  const load = async (after: string | null) => {
    setLoading(true);
    setErr(null);
    try {
      const r = await get("/users", { q: search, after: after ?? undefined, pageSize: 50 });
      setUsers((u) => (after ? [...u, ...r.users] : r.users));
      setNext(r.next);
      setTotal(r.total);
    } catch (e) {
      setErr(e as Error);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    load(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, tick]);
  useEffect(() => {
    const t = setTimeout(() => setSearch(q), 250);
    return () => clearTimeout(t);
  }, [q]);

  const setDisabled = async (u: User, disabled: boolean) => {
    try {
      const r = await api("PATCH", `/users/${encodeURIComponent(u.uid)}`, { body: { disabled } });
      setUsers((xs) => xs.map((x) => (x.uid === u.uid ? r.user : x)));
      toast(disabled ? "Account disabled. Its sessions end at once." : "Account enabled");
    } catch (e) {
      toast((e as Error).message, "error");
    }
  };

  return (
    <>
      <Topbar title="Users">
        <div className="row rel" style={{ width: 320 }}>
          <input className="input grow" placeholder="Search by email, name or UID" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search users" style={{ paddingLeft: 32 }} />
          <span style={{ position: "absolute", left: 10, top: 8, width: 15, height: 15, color: "var(--muted)" }}>
            <Icon.search />
          </span>
        </div>
        <button className="btn primary" onClick={() => setDialog({ kind: "add" })}>
          <Icon.plus /> Add user
        </button>
      </Topbar>
      <div className="content">
        <ErrorBox error={err} />
        <div className="card">
          <div className="card-head">
            <h2>{search ? "Matching users" : "All users"}</h2>
            <span className="badge">{total.toLocaleString()}</span>
            <div className="spacer" />
            <button className="btn ghost sm" onClick={() => setTick((t) => t + 1)}>
              <Icon.refresh /> Refresh
            </button>
          </div>
          <table className="table">
            <thead>
              <tr>
                <th>Identifier</th>
                <th>Providers</th>
                <th>Created</th>
                <th>Signed in</th>
                <th>User UID</th>
                <th style={{ width: 40 }} />
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.uid} data-uid={u.uid}>
                  <td>
                    <div className="row">
                      <Avatar u={u} />
                      <div style={{ minWidth: 0 }}>
                        <div className="row" style={{ gap: 6 }}>
                          <span className="ellipsis" style={{ fontWeight: 550 }}>
                            {u.email || u.phoneNumber || "(anonymous)"}
                          </span>
                          {u.disabled && <span className="badge red">Disabled</span>}
                          {u.customClaims && Object.keys(u.customClaims).length > 0 && (
                            <span className="badge blue" title={JSON.stringify(u.customClaims)}>
                              claims
                            </span>
                          )}
                        </div>
                        {u.displayName && <div className="hint ellipsis">{u.displayName}</div>}
                      </div>
                    </div>
                  </td>
                  <td>
                    <div className="row" style={{ gap: 4, flexWrap: "wrap" }}>
                      {(u.providerData ?? []).map((p) => (
                        <span key={p.providerId} className="badge">
                          {PROVIDER_LABEL[p.providerId] ?? p.providerId}
                        </span>
                      ))}
                      {!(u.providerData ?? []).length && <span className="badge">Anonymous</span>}
                    </div>
                  </td>
                  <td className="muted">{fmtDate(u.metadata?.creationTime)}</td>
                  <td className="muted">{u.metadata?.lastSignInTime ? fmtAgo(u.metadata.lastSignInTime) : "-"}</td>
                  <td>
                    <code className="muted">{u.uid}</code>
                  </td>
                  <td>
                    <Menu label={`Actions for ${u.email || u.uid}`}>
                      {(close) => (
                        <>
                          <button
                            onClick={() => {
                              close();
                              setDisabled(u, !u.disabled);
                            }}
                          >
                            {u.disabled ? "Enable account" : "Disable account"}
                          </button>
                          <button
                            onClick={() => {
                              close();
                              setDialog({ kind: "claims", user: u });
                            }}
                          >
                            Edit custom claims
                          </button>
                          <button
                            onClick={() => {
                              close();
                              setDialog({ kind: "revoke", user: u });
                            }}
                          >
                            Sign out everywhere
                          </button>
                          <button
                            onClick={() => {
                              close();
                              navigator.clipboard?.writeText(u.uid);
                              toast("UID copied");
                            }}
                          >
                            Copy UID
                          </button>
                          <hr />
                          <button
                            className="danger"
                            onClick={() => {
                              close();
                              setDialog({ kind: "delete", user: u });
                            }}
                          >
                            Delete account
                          </button>
                        </>
                      )}
                    </Menu>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {loading && <Loading />}
          {!loading && users.length === 0 && (
            <div className="empty">
              <Icon.users />
              {search ? "No user matches this search." : "No users yet."}
            </div>
          )}
          {next && !loading && (
            <div className="card-body">
              <button className="btn sm" onClick={() => load(next)}>
                Load more
              </button>
            </div>
          )}
        </div>
      </div>
      {dialog?.kind === "add" && <AddUserDialog onClose={() => setDialog(null)} onSaved={() => setTick((t) => t + 1)} />}
      {dialog?.kind === "claims" && dialog.user && <ClaimsDialog user={dialog.user} onClose={() => setDialog(null)} onSaved={() => setTick((t) => t + 1)} />}
      {dialog?.kind === "revoke" && dialog.user && (
        <Confirm
          title="Sign out everywhere?"
          body={<>Every refresh token of {dialog.user.email || dialog.user.uid} is revoked. ID tokens already issued stop working for checks that verify revocation.</>}
          confirmLabel="Revoke sessions"
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            await api("POST", `/users/${encodeURIComponent(dialog.user!.uid)}/revoke`);
            toast("Sessions revoked");
          }}
        />
      )}
      {dialog?.kind === "delete" && dialog.user && (
        <Confirm
          title="Delete account?"
          danger
          body={<>The account {dialog.user.email || dialog.user.uid}, its sign-in methods and its sessions are deleted. Documents it wrote stay. This cannot be undone.</>}
          confirmLabel="Delete account"
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            await api("DELETE", `/users/${encodeURIComponent(dialog.user!.uid)}`);
            setUsers((xs) => xs.filter((x) => x.uid !== dialog.user!.uid));
            setTotal((t) => Math.max(0, t - 1));
            toast("Account deleted");
          }}
        />
      )}
    </>
  );
}

