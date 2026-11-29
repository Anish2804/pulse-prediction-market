import { Component, forwardRef, useEffect, useId, useRef, type ButtonHTMLAttributes, type ErrorInfo, type KeyboardEvent, type ReactNode } from 'react';
import clsx from 'clsx';
import { IconAlert, IconRefresh, IconX } from './icons';

// ── Button ───────────────────────────────────────────────────────────────────────────────

type Variant = 'primary' | 'secondary' | 'ghost' | 'yes' | 'no' | 'danger';
export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: 'sm' | 'md' | 'lg';
  loading?: boolean;
}

const variants: Record<Variant, string> = {
  primary: 'bg-accent-strong text-white hover:bg-[#6240e0]', // white on #7354f5 = 4.87:1
  secondary: 'bg-surface-3 text-text hover:bg-line border border-line-strong',
  ghost: 'text-muted hover:text-text hover:bg-surface-2',
  yes: 'bg-yes text-[#04150d] hover:brightness-110',
  no: 'bg-no text-[#1d0308] hover:brightness-110',
  danger: 'bg-no/15 text-no hover:bg-no/25 border border-no/30',
};
const sizes = { sm: 'h-8 px-3 text-xs', md: 'h-10 px-4 text-sm', lg: 'h-12 px-5 text-base' };

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ variant = 'secondary', size = 'md', loading, className, children, disabled, ...rest }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={clsx(
        'inline-flex select-none items-center justify-center gap-2 rounded-lg font-semibold transition-[background-color,filter,opacity] disabled:cursor-not-allowed disabled:opacity-50',
        variants[variant],
        sizes[size],
        className,
      )}
      {...rest}
    >
      {loading && <span className="size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true" />}
      {children}
    </button>
  );
});

// ── Badge ────────────────────────────────────────────────────────────────────────────────

export function Badge({ tone = 'neutral', children, className }: { tone?: 'neutral' | 'yes' | 'no' | 'warn' | 'accent' | 'live' | 'info'; children: ReactNode; className?: string }) {
  const tones = {
    neutral: 'bg-surface-3 text-muted',
    yes: 'bg-yes-dim text-yes',
    no: 'bg-no-dim text-no',
    warn: 'bg-warn/15 text-warn',
    accent: 'bg-accent/15 text-accent-fg',
    info: 'bg-info/15 text-info',
    live: 'bg-no/15 text-no',
  };
  return (
    <span className={clsx('inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide', tones[tone], className)}>
      {tone === 'live' && <span className="size-1.5 animate-pulse rounded-full bg-no" aria-hidden="true" />}
      {children}
    </span>
  );
}

// ── Segmented control / tabs (roving tabindex, arrow keys) ───────────────────────────────

export interface SegmentOption<T extends string> {
  value: T;
  label: ReactNode;
  className?: string;
  activeClassName?: string;
  disabled?: boolean;
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
  size = 'md',
  className,
  role = 'radiogroup',
}: {
  options: SegmentOption<T>[];
  value: T;
  onChange: (v: T) => void;
  label: string;
  size?: 'sm' | 'md';
  className?: string;
  role?: 'radiogroup' | 'tablist';
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKey = (e: KeyboardEvent, i: number) => {
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    let j = i;
    for (let k = 0; k < options.length; k++) {
      j = (j + dir + options.length) % options.length;
      if (!options[j]!.disabled) break;
    }
    onChange(options[j]!.value);
    refs.current[j]?.focus();
  };
  return (
    <div role={role} aria-label={label} className={clsx('inline-flex rounded-lg bg-surface-2 p-0.5', className)}>
      {options.map((o, i) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role={role === 'tablist' ? 'tab' : 'radio'}
            aria-checked={role === 'radiogroup' ? active : undefined}
            aria-selected={role === 'tablist' ? active : undefined}
            tabIndex={active ? 0 : -1}
            disabled={o.disabled}
            onClick={() => onChange(o.value)}
            onKeyDown={(e) => onKey(e, i)}
            className={clsx(
              'flex-1 whitespace-nowrap rounded-md font-semibold transition-colors disabled:opacity-40',
              size === 'sm' ? 'px-2.5 py-1 text-xs' : 'px-3 py-1.5 text-sm',
              active ? (o.activeClassName ?? 'bg-surface-3 text-text shadow-sm') : 'text-muted hover:text-text',
              o.className,
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

// ── Dialog (native <dialog>: built-in focus trap, Esc to close, top layer) ──────────────

export function Dialog({ open, onClose, title, children, description, wide }: { open: boolean; onClose: () => void; title: string; description?: string | undefined; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal?.();
      // showModal() focuses the first focusable element (the close button). Move focus to the
      // element marked as the dialog's primary action instead, so Enter does the expected thing.
      d.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    }
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      onClose={onClose}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose(); // click on backdrop
      }}
      className={clsx('m-auto w-[calc(100%-2rem)] rounded-2xl border border-line bg-surface p-0 text-text shadow-[var(--shadow-pop)]', wide ? 'max-w-2xl' : 'max-w-md')}
    >
      {open && (
        <div className="p-5">
          <div className="mb-4 flex items-start justify-between gap-4">
            <div>
              <h2 id={titleId} className="text-lg font-semibold">
                {title}
              </h2>
              {description && (
                <p id={descId} className="mt-1 text-sm text-muted">
                  {description}
                </p>
              )}
            </div>
            <button type="button" onClick={onClose} className="rounded-md p-1 text-muted hover:bg-surface-2 hover:text-text" aria-label="Close dialog">
              <IconX className="size-5" />
            </button>
          </div>
          {children}
        </div>
      )}
    </dialog>
  );
}

// ── Loading / empty / error states ───────────────────────────────────────────────────────

export function Skeleton({ className }: { className?: string }) {
  return <div className={clsx('skeleton', className)} aria-hidden="true" />;
}

export function LoadingBlock({ label = 'Loading', rows = 3, className }: { label?: string; rows?: number; className?: string }) {
  return (
    <div role="status" aria-live="polite" className={clsx('space-y-2', className)}>
      <span className="sr-only">{label}…</span>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-10 w-full" />
      ))}
    </div>
  );
}

export function EmptyState({ title, body, action, icon }: { title: string; body?: ReactNode; action?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-6 py-10 text-center">
      {icon && <div className="mb-1 text-faint">{icon}</div>}
      <p className="font-semibold">{title}</p>
      {body && <p className="max-w-sm text-sm text-muted">{body}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

export function ErrorState({ title = 'Something went wrong', body, onRetry }: { title?: string; body?: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex flex-col items-center justify-center gap-2 px-6 py-10 text-center">
      <IconAlert className="size-6 text-no" />
      <p className="font-semibold">{title}</p>
      {body && <p className="max-w-sm text-sm text-muted">{body}</p>}
      {onRetry && (
        <Button size="sm" onClick={onRetry} className="mt-2">
          <IconRefresh className="size-3.5" /> Try again
        </Button>
      )}
    </div>
  );
}

/** Contain render errors to one panel instead of blanking the whole terminal. */
export class ErrorBoundary extends Component<{ children: ReactNode; label?: string; fallback?: ReactNode }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[PULSE] ${this.props.label ?? 'panel'} crashed`, error, info.componentStack);
  }
  override render() {
    if (this.state.error) {
      return this.props.fallback ?? <ErrorState title={`${this.props.label ?? 'This panel'} failed to load`} body="The rest of the app keeps working. Your orders and balances are unaffected." onRetry={() => this.setState({ error: null })} />;
    }
    return this.props.children;
  }
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded border border-line-strong bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-muted">{children}</kbd>;
}

export function VisuallyHidden({ children }: { children: ReactNode }) {
  return <span className="sr-only">{children}</span>;
}
