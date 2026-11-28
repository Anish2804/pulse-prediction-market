import { useEffect } from 'react';
import { create } from 'zustand';
import clsx from 'clsx';
import { IconCheck, IconInfo, IconX, IconAlert } from './icons';

export interface Toast {
  id: number;
  kind: 'success' | 'error' | 'info';
  title: string;
  body?: string;
}

interface ToastState {
  toasts: Toast[];
  push(t: Omit<Toast, 'id'>): void;
  dismiss(id: number): void;
}

let nextId = 1;
export const useToasts = create<ToastState>((set) => ({
  toasts: [],
  push: (t) => set((s) => ({ toasts: [...s.toasts.slice(-3), { ...t, id: nextId++ }] })),
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

export const toast = (t: Omit<Toast, 'id'>) => useToasts.getState().push(t);

/**
 * Notifications. Success/info use role="status" (polite) and errors use role="alert" (assertive),
 * so screen-reader users hear fills and failures without losing focus.
 */
export function Toaster() {
  const toasts = useToasts((s) => s.toasts);
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-20 z-50 flex flex-col items-center gap-2 px-4 sm:bottom-6 sm:right-6 sm:left-auto sm:items-end">
      {toasts.map((t) => (
        <ToastItem key={t.id} toast={t} />
      ))}
    </div>
  );
}

function ToastItem({ toast: t }: { toast: Toast }) {
  const dismiss = useToasts((s) => s.dismiss);
  useEffect(() => {
    const timer = setTimeout(() => dismiss(t.id), t.kind === 'error' ? 7000 : 4500);
    return () => clearTimeout(timer);
  }, [t.id, t.kind, dismiss]);
  const Icon = t.kind === 'success' ? IconCheck : t.kind === 'error' ? IconAlert : IconInfo;
  return (
    <div
      role={t.kind === 'error' ? 'alert' : 'status'}
      className={clsx(
        'pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-xl border bg-surface-2 p-3 shadow-[var(--shadow-pop)]',
        t.kind === 'success' && 'border-yes/40',
        t.kind === 'error' && 'border-no/50',
        t.kind === 'info' && 'border-line-strong',
      )}
    >
      <Icon className={clsx('mt-0.5 size-4 shrink-0', t.kind === 'success' ? 'text-yes' : t.kind === 'error' ? 'text-no' : 'text-info')} />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold">{t.title}</p>
        {t.body && <p className="mt-0.5 text-sm text-muted">{t.body}</p>}
      </div>
      <button type="button" onClick={() => dismiss(t.id)} className="rounded p-0.5 text-faint hover:text-text" aria-label="Dismiss notification">
        <IconX className="size-4" />
      </button>
    </div>
  );
}
