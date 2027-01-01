import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

// ------------------------------------------------------------------ icons (24px stroke icons, drawn for the console)
const P = { fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
const svg = (d: ReactNode) => () => (
  <svg viewBox="0 0 24 24" {...P} aria-hidden="true">
    {d}
  </svg>
);
export const Icon = {
  overview: svg(<><rect x="3" y="3" width="7" height="9" rx="1.5" /><rect x="14" y="3" width="7" height="5" rx="1.5" /><rect x="14" y="12" width="7" height="9" rx="1.5" /><rect x="3" y="16" width="7" height="5" rx="1.5" /></>),
  data: svg(<><ellipse cx="12" cy="5.5" rx="7.5" ry="2.8" /><path d="M4.5 5.5v13c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8v-13" /><path d="M4.5 12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8" /></>),
  users: svg(<><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20c.6-3.6 3.2-5.5 6.5-5.5s5.9 1.9 6.5 5.5" /><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.8c2 .7 3.2 2.4 3.5 5.2" /></>),
  storage: svg(<><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2.5h7.5A2.5 2.5 0 0 1 21 10v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z" /></>),
  live: svg(<><path d="M3 12h3.5l2.5-7 5 14 2.5-7H21" /></>),
  migration: svg(<><path d="M4 7h12l-3.5-3.5M20 17H8l3.5 3.5" /></>),
  functions: svg(<><path d="M14.5 3.5c-2.5 0-3.3 1.6-3.8 4L9 17c-.5 2.4-1.3 3.5-3.5 3.5" /><path d="M7.5 9.5h8" /><path d="M15 13l5 5M20 13l-5 5" /></>),
  collection: svg(<><path d="M4 6.5h16M4 12h16M4 17.5h10" /></>),
  doc: svg(<><path d="M6.5 3h7.5L19 8v11.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 19.5v-15A1.5 1.5 0 0 1 6.5 3z" /><path d="M13.5 3v5H19" /></>),
  plus: svg(<path d="M12 5v14M5 12h14" />),
  chevron: svg(<path d="M9 6l6 6-6 6" />),
  home: svg(<><path d="M3.5 11 12 4l8.5 7" /><path d="M5.5 9.5V20h13V9.5" /></>),
  filter: svg(<path d="M4 5h16l-6.2 7.5V19l-3.6-1.8v-4.7z" />),
  close: svg(<path d="M6 6l12 12M18 6 6 18" />),
  trash: svg(<><path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l.9 12.2a1.5 1.5 0 0 0 1.5 1.3h6.2a1.5 1.5 0 0 0 1.5-1.3L17.5 7" /></>),
  edit: svg(<><path d="M4 20h4L19 9l-4-4L4 16z" /><path d="M13.5 6.5l4 4" /></>),
  more: svg(<><circle cx="5.5" cy="12" r="1.2" /><circle cx="12" cy="12" r="1.2" /><circle cx="18.5" cy="12" r="1.2" /></>),
  download: svg(<><path d="M12 4v11M7 10.5l5 5 5-5" /><path d="M4.5 19.5h15" /></>),
  upload: svg(<><path d="M12 15.5v-11M7 9l5-5 5 5" /><path d="M4.5 19.5h15" /></>),
  folder: svg(<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2.5h7.5A2.5 2.5 0 0 1 21 10v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z" />),
  file: svg(<><path d="M6.5 3h7.5L19 8v11.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 19.5v-15A1.5 1.5 0 0 1 6.5 3z" /><path d="M13.5 3v5H19" /></>),
  image: svg(<><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><circle cx="9" cy="10" r="1.8" /><path d="M20.5 16l-5-5L6 19.5" /></>),
  refresh: svg(<><path d="M20 11a8 8 0 0 0-14.3-4.3L4 8.5M4 4v4.5h4.5" /><path d="M4 13a8 8 0 0 0 14.3 4.3l1.7-1.8M20 20v-4.5h-4.5" /></>),
  pause: svg(<><path d="M8.5 5v14M15.5 5v14" /></>),
  play: svg(<path d="M7 4.5v15l12-7.5z" />),
  logout: svg(<><path d="M14 4.5h4A1.5 1.5 0 0 1 19.5 6v12a1.5 1.5 0 0 1-1.5 1.5h-4" /><path d="M10 16.5 5.5 12 10 7.5M5.5 12H15" /></>),
  search: svg(<><circle cx="11" cy="11" r="6.5" /><path d="m20 20-4.4-4.4" /></>),
  shield: svg(<path d="M12 3.5 5 6v5.5c0 4.4 3 7.9 7 9 4-1.1 7-4.6 7-9V6z" />),
  key: svg(<><circle cx="8" cy="15" r="4" /><path d="M11 12l8.5-8.5M16.5 6.5l2.5 2.5M14 9l2 2" /></>),
  alert: svg(<><path d="M12 4 2.8 19.5h18.4z" /><path d="M12 10v4.5M12 17.3v.2" /></>),
  check: svg(<path d="m5 12.5 4.5 4.5L19 7.5" />),
  bolt: svg(<path d="M13 3 5 13.5h6L10 21l8-10.5h-6z" />),
  clock: svg(<><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>),
};

export function Flame({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} aria-hidden="true">
      <path d="M16 4c3.4 4.7 8 8.3 8 14a8 8 0 0 1-16 0c0-3 1.4-5.2 3.2-7.3.3 2.3 1.5 3.9 3.3 4.7C14 11.3 14.4 7.5 16 4Z" fill="#ff6a3d" />
      <path d="M16 15.5c1.4 1.9 3.2 3.1 3.2 5.4a3.2 3.2 0 0 1-6.4 0c0-1.5.8-2.5 1.7-3.4.2.8.6 1.3 1.2 1.6-.2-1.4 0-2.6.3-3.6Z" fill="#ffd2a8" />
    </svg>
  );
}

// ------------------------------------------------------------------ async state
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]): { data: T | undefined; error: Error | null; loading: boolean; reload: () => void } {
  const [state, setState] = useState<{ data: T | undefined; error: Error | null; loading: boolean }>({ data: undefined, error: null, loading: true });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    fn().then(
      (data) => live && setState({ data, error: null, loading: false }),
      (error) => live && setState({ data: undefined, error, loading: false })
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { ...state, reload: useCallback(() => setTick((t) => t + 1), []) };
}

// ------------------------------------------------------------------ toasts
const ToastCtx = createContext<(msg: string, kind?: "ok" | "error") => void>(() => {});
export const useToast = () => useContext(ToastCtx);
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Array<{ id: number; msg: string; kind: string }>>([]);
  const push = useCallback((msg: string, kind: "ok" | "error" = "ok") => {
    const id = Math.random();
    setItems((xs) => [...xs, { id, msg, kind }]);
    setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== id)), kind === "error" ? 6000 : 3000);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toast-wrap" role="status">
        {items.map((t) => (
          <div key={t.id} className={`toast ${t.kind === "error" ? "error" : ""}`}>
            {t.msg}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

// ------------------------------------------------------------------ modal
export function Modal({ title, sub, children, foot, onClose, size }: { title: string; sub?: ReactNode; children?: ReactNode; foot: ReactNode; onClose: () => void; size?: "wide" | "narrow" }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${size ?? ""}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h2>{title}</h2>
          {sub && <p>{sub}</p>}
        </div>
        {children && <div className="modal-body">{children}</div>}
        <div className="modal-foot">{foot}</div>
      </div>
    </div>
  );
}

export function Confirm({
  title,
  body,
  confirmLabel,
  danger,
  onConfirm,
  onClose,
  extra,
}: {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void> | void;
  onClose: () => void;
  extra?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal
      title={title}
      sub={body}
      size="narrow"
      onClose={onClose}
      foot={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className={`btn ${danger ? "danger" : "primary"}`}
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setErr(null);
              try {
                await onConfirm();
                onClose();
              } catch (e) {
                setErr((e as Error).message);
                setBusy(false);
              }
            }}
          >
            {busy && <span className="spin" />}
            {confirmLabel}
          </button>
        </>
      }
    >
      {extra}
      {err && <div className="error-box">{err}</div>}
    </Modal>
  );
}

export function Menu({ children, label = "More actions" }: { children: (close: () => void) => ReactNode; label?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open]);
  return (
    <div className="rel" ref={ref}>
      <button
        className="btn ghost sm icon"
        aria-label={label}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
      >
        <Icon.more />
      </button>
      {open && (
        <div className="menu" onClick={(e) => e.stopPropagation()}>
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

export function Loading() {
  return (
    <div className="empty">
      <span className="spin" />
    </div>
  );
}

export function ErrorBox({ error }: { error: Error | null | undefined }) {
  if (!error) return null;
  return <div className="error-box">{error.message}</div>;
}

// ------------------------------------------------------------------ formatting
export function fmtNum(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "-";
  return n.toLocaleString("en-US");
}
export function fmtBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "-";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}
export function fmtAgo(iso: string | number | null | undefined): string {
  if (!iso) return "-";
  const t = typeof iso === "number" ? iso : new Date(iso).getTime();
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return new Date(t).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}
export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  return d.toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
