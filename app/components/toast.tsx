"use client";

import { createContext, useCallback, useContext, useState, type ReactNode } from "react";

type Kind = "pending" | "success" | "error";
interface Toast {
  id: number;
  kind: Kind;
  title: string;
  detail?: string;
  href?: string;
}

interface Ctx {
  push(t: Omit<Toast, "id">): number;
  update(id: number, t: Partial<Omit<Toast, "id">>): void;
}

const ToastCtx = createContext<Ctx | null>(null);

export function useToast(): Ctx {
  const c = useContext(ToastCtx);
  if (!c) throw new Error("ToastProvider missing");
  return c;
}

let nextId = 1;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);

  const scheduleClose = useCallback((id: number, kind: Kind) => {
    if (kind === "pending") return;
    setTimeout(() => setToasts((ts) => ts.filter((t) => t.id !== id)), kind === "error" ? 12_000 : 7_000);
  }, []);

  const push = useCallback(
    (t: Omit<Toast, "id">) => {
      const id = nextId++;
      setToasts((ts) => [...ts.slice(-3), { ...t, id }]);
      scheduleClose(id, t.kind);
      return id;
    },
    [scheduleClose],
  );

  const update = useCallback(
    (id: number, t: Partial<Omit<Toast, "id">>) => {
      setToasts((ts) => ts.map((x) => (x.id === id ? { ...x, ...t } : x)));
      if (t.kind) scheduleClose(id, t.kind);
    },
    [scheduleClose],
  );

  return (
    <ToastCtx.Provider value={{ push, update }}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.kind}`}>
            <div className="toast-title">
              <span className="toast-dot" aria-hidden />
              {t.title}
            </div>
            {t.detail && <div className="toast-detail">{t.detail}</div>}
            {t.href && (
              <a className="toast-link" href={t.href} target="_blank" rel="noreferrer">
                View on Solana Explorer
              </a>
            )}
            <button
              className="toast-close"
              aria-label="Dismiss"
              onClick={() => setToasts((ts) => ts.filter((x) => x.id !== t.id))}
            >
              ×
            </button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}
