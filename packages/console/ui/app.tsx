import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api, get, setUnauthenticatedHandler } from "./api";
import { Flame, Icon, Loading, ToastProvider } from "./components";
import { DataPage } from "./pages/data";
import { FunctionsPage } from "./pages/functions";
import { LivePage } from "./pages/live";
import { MigrationPage } from "./pages/migration";
import { OverviewPage } from "./pages/overview";
import { StoragePage } from "./pages/storage";
import { UsersPage } from "./pages/users";

export interface Session {
  projectId: string;
  roles: string[];
  databases: string[];
  features: { users: boolean; storage: boolean; metrics: boolean };
  buckets: string[];
}

interface Ctx extends Session {
  db: string;
  setDb: (db: string) => void;
}
const SessionCtx = createContext<Ctx>(null as any);
export const useSession = () => useContext(SessionCtx);

/** Hash route: "#/data/users/alice" -> ["data", "users/alice"]. */
export function useRoute(): [string, string] {
  const parse = (): [string, string] => {
    const h = decodeURI(location.hash.replace(/^#\/?/, ""));
    const i = h.indexOf("/");
    return i < 0 ? [h || "overview", ""] : [h.slice(0, i), h.slice(i + 1)];
  };
  const [r, setR] = useState(parse);
  useEffect(() => {
    const on = () => setR(parse());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return r;
}

export function go(page: string, rest = "") {
  location.hash = "#/" + page + (rest ? "/" + encodeURI(rest) : "");
}

function Login({ onDone }: { onDone: () => void }) {
  const [token, setToken] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="login-wrap">
      <div className="card login">
        <div className="brand">
          <div className="brand-mark">
            <Flame size={18} />
          </div>
          <div>
            <div className="brand-name">Cinder</div>
            <div className="brand-sub">Admin console</div>
          </div>
        </div>
        <h1>Sign in</h1>
        <p>Enter the admin token this server was started with (CINDER_CONSOLE_TOKEN).</p>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setErr(null);
            try {
              await api("POST", "/login", { body: { token } });
              onDone();
            } catch (e) {
              setErr((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <div className="field">
            <label htmlFor="token">Admin token</label>
            <input id="token" className="input" type="password" autoComplete="current-password" autoFocus value={token} onChange={(e) => setToken(e.target.value)} />
          </div>
          {err && <div className="error-box">{err}</div>}
          <button className="btn primary" type="submit" disabled={busy || !token}>
            {busy && <span className="spin" />}
            Sign in
          </button>
        </form>
      </div>
    </div>
  );
}

const NAV: Array<{ id: string; label: string; icon: () => ReactNode; feature?: keyof Session["features"] }> = [
  { id: "overview", label: "Overview", icon: Icon.overview },
  { id: "data", label: "Data", icon: Icon.data },
  { id: "users", label: "Users", icon: Icon.users, feature: "users" },
  { id: "storage", label: "Storage", icon: Icon.storage, feature: "storage" },
];
const NAV_OPS: typeof NAV = [
  { id: "live", label: "Live changes", icon: Icon.live },
  { id: "migration", label: "Migration", icon: Icon.migration },
  { id: "functions", label: "Functions", icon: Icon.functions },
];

function Shell({ session, onLogout }: { session: Session; onLogout: () => void }) {
  const [page, rest] = useRoute();
  const [db, setDb] = useState(() => localStorage.getItem("cinder.db") || session.databases[0] || "(default)");
  useEffect(() => {
    if (!session.databases.includes(db)) setDb(session.databases[0] ?? "(default)");
  }, [db, session.databases]);
  const ctx: Ctx = {
    ...session,
    db,
    setDb: (d) => {
      localStorage.setItem("cinder.db", d);
      setDb(d);
    },
  };
  const item = (n: (typeof NAV)[number]) =>
    n.feature && !session.features[n.feature] ? null : (
      <a key={n.id} className={`nav-item ${page === n.id ? "active" : ""}`} href={`#/${n.id}`}>
        <n.icon />
        {n.label}
      </a>
    );
  let body: ReactNode;
  switch (page) {
    case "data":
      body = <DataPage path={rest} />;
      break;
    case "users":
      body = <UsersPage />;
      break;
    case "storage":
      body = <StoragePage rest={rest} />;
      break;
    case "live":
      body = <LivePage />;
      break;
    case "migration":
      body = <MigrationPage />;
      break;
    case "functions":
      body = <FunctionsPage />;
      break;
    default:
      body = <OverviewPage />;
  }
  return (
    <SessionCtx.Provider value={ctx}>
      <div className="shell">
        <aside className="sidebar">
          <div className="brand">
            <div className="brand-mark">
              <Flame size={18} />
            </div>
            <div>
              <div className="brand-name">Cinder</div>
              <div className="brand-sub">{session.projectId}</div>
            </div>
          </div>
          {NAV.map(item)}
          <div className="nav-label">Operations</div>
          {NAV_OPS.map(item)}
          <div className="sidebar-foot">
            {session.databases.length > 1 && (
              <select className="select sm" aria-label="Database" value={db} onChange={(e) => ctx.setDb(e.target.value)}>
                {session.databases.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            )}
            <div className="row" style={{ flexWrap: "wrap", gap: 4 }}>
              {session.roles.map((r) => (
                <span key={r} className="badge">
                  {r}
                </span>
              ))}
            </div>
            <button
              className="btn ghost sm"
              style={{ justifyContent: "flex-start", padding: "0 4px" }}
              onClick={async () => {
                await api("POST", "/logout").catch(() => {});
                onLogout();
              }}
            >
              <Icon.logout /> Sign out
            </button>
          </div>
        </aside>
        <main className="main">{body}</main>
      </div>
    </SessionCtx.Provider>
  );
}

export function App() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const load = () =>
    get<{ authenticated: boolean } & Session>("/session").then(
      (s) => setSession(s.authenticated ? s : null),
      () => setSession(null)
    );
  useEffect(() => {
    setUnauthenticatedHandler(() => setSession(null));
    load();
  }, []);
  return (
    <ToastProvider>
      {session === undefined ? <Loading /> : session === null ? <Login onDone={load} /> : <Shell session={session} onLogout={() => setSession(null)} />}
    </ToastProvider>
  );
}

export function Topbar({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <div className="topbar">
      <h1>{title}</h1>
      <div className="spacer" />
      {children}
    </div>
  );
}
