import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { create } from 'zustand';
import { persist, createJSONStorage, type StateStorage } from 'zustand/middleware';
import { getRuntime } from '@/client/runtime';

// ── One shared clock ─────────────────────────────────────────────────────────────────────
// Every countdown on screen reads from ONE interval instead of each owning a timer.

const clockListeners = new Set<() => void>();
let clockNow = Date.now();
let clockTimer: ReturnType<typeof setInterval> | undefined;

function subscribeClock(cb: () => void) {
  clockListeners.add(cb);
  if (!clockTimer) {
    clockTimer = setInterval(() => {
      clockNow = Date.now();
      for (const l of clockListeners) l();
    }, 1000);
  }
  return () => {
    clockListeners.delete(cb);
    if (clockListeners.size === 0 && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = undefined;
    }
  };
}

/** Server-aligned "now", ticking once per second. */
export function useServerNow(): number {
  const now = useSyncExternalStore(subscribeClock, () => clockNow);
  let offset: number;
  try {
    offset = getRuntime().client.info.clockOffsetMs;
  } catch {
    offset = 0;
  }
  return now + offset;
}

// ── Keyboard shortcuts ───────────────────────────────────────────────────────────────────

const isTyping = (el: EventTarget | null) => {
  const t = el as HTMLElement | null;
  return Boolean(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable));
};

/** Single-key shortcuts, ignored while typing in a field or when a modifier is held. */
export function useHotkeys(map: Record<string, (e: KeyboardEvent) => void>, enabled = true) {
  const ref = useRef(map);
  useEffect(() => {
    ref.current = map;
  });
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      if (isTyping(e.target) && e.key !== 'Escape') return;
      if (document.querySelector('dialog[open]') && e.key !== 'Escape') return;
      const fn = ref.current[e.key];
      if (fn) {
        e.preventDefault();
        fn(e);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled]);
}

// ── Settings (per-viewer conveniences, persisted when storage is available) ──────────────

export const safeStorage: StateStorage = {
  getItem: (k) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  setItem: (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* storage blocked (private mode): settings simply don't persist */
    }
  },
  removeItem: (k) => {
    try {
      localStorage.removeItem(k);
    } catch {
      /* ignore */
    }
  },
};

interface Settings {
  confirmOrders: boolean;
  slippageCents: number;
  bookPerspective: 'YES' | 'NO';
  set<K extends keyof Omit<Settings, 'set'>>(k: K, v: Settings[K]): void;
}

export const useSettings = create<Settings>()(
  persist(
    (set) => ({
      confirmOrders: true,
      slippageCents: 3,
      bookPerspective: 'YES',
      set: (k, v) => set({ [k]: v } as Partial<Settings>),
    }),
    { name: 'pulse-settings', storage: createJSONStorage(() => safeStorage) },
  ),
);

/** Remember the previous value, e.g. to flash a price up/down. */
export function usePrevious<T>(value: T): T | undefined {
  const [state, setState] = useState<{ cur: T; prev: T | undefined }>({ cur: value, prev: undefined });
  if (state.cur !== value) setState({ cur: value, prev: state.cur });
  return state.prev;
}

export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      const m = window.matchMedia(query);
      m.addEventListener('change', cb);
      return () => m.removeEventListener('change', cb);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}
