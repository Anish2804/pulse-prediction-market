import { StrictMode, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router';
import { QueryClientProvider } from '@tanstack/react-query';
import { create } from 'zustand';
import '@fontsource-variable/inter';
import './styles.css';
import { createRuntime, type Runtime } from '@/client/runtime';
import { getServerUrl } from '@/client/mode';
import { createRouter } from '@/app/routes';
import { startVitals } from '@/ui/vitals';
import { Button, ErrorBoundary } from '@/ui/primitives';
import { PulseLogo } from '@/ui/icons';

/**
 * One exchange per browser profile. The simulated exchange persists to IndexedDB, so two tabs
 * running their own copies would overwrite each other. A Web Lock makes exactly one tab the
 * owner; another tab can "Use PULSE here", which steals the lock, and the old tab stops itself.
 *
 * Lock state lives in a tiny external store (not React state set from effects), so it is
 * acquired exactly once even under StrictMode's double-invoked effects.
 */
type LockState = 'waiting' | 'owner' | 'other-tab' | 'taken';
const LOCK = 'pulse-exchange-owner';
const useLock = create<{ state: LockState }>(() => ({ state: 'waiting' }));
let runtime: Runtime | undefined;
let serverTransport: Runtime['transport'] | undefined;

function acquire(steal: boolean) {
  if (!('locks' in navigator)) {
    useLock.setState({ state: 'owner' });
    return;
  }
  navigator.locks
    .request(LOCK, steal ? { steal: true } : { ifAvailable: true }, (lock) => {
      if (!lock) {
        useLock.setState({ state: 'other-tab' });
        return undefined;
      }
      useLock.setState({ state: 'owner' });
      return new Promise<void>(() => {}); // hold the lock for the life of this tab
    })
    .catch(() => {
      // Another tab stole the lock: stop our exchange so only one copy is ever running.
      runtime?.client.close();
      useLock.setState({ state: 'taken' });
    });
}

function App() {
  const state = useLock((s) => s.state);
  if (state === 'other-tab' || state === 'taken') {
    return (
      <div className="grid min-h-dvh place-items-center px-6 text-center">
        <div className="max-w-sm">
          <PulseLogo className="mx-auto mb-4 size-10" />
          <h1 className="text-xl font-bold">{state === 'taken' ? 'PULSE moved to another tab' : 'PULSE is open in another tab'}</h1>
          <p className="mt-2 text-sm text-muted">Your simulated exchange runs in one tab at a time so balances and orders never conflict.</p>
          <Button variant="primary" className="mt-5" onClick={() => (state === 'taken' ? location.reload() : acquire(true))}>
            Use PULSE here
          </Button>
        </div>
      </div>
    );
  }
  if (state === 'waiting') return <Splash />;
  runtime ??= createRuntime(serverTransport);
  return <Shell runtime={runtime} />;
}

function Shell({ runtime: rt }: { runtime: Runtime }) {
  const router = useMemo(() => createRouter(import.meta.env.BASE_URL.replace(/\/$/, '') || '/'), []);
  return (
    <QueryClientProvider client={rt.queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}

function Splash() {
  return (
    <div className="grid min-h-dvh place-items-center" role="status">
      <div className="flex items-center gap-3 text-muted">
        <PulseLogo className="size-8 animate-pulse" /> Starting exchange…
      </div>
    </div>
  );
}

// Server mode: connect to the shared exchange. The socket code (and its validator) is a separate
// chunk that demo builds never download. No tab lock: there is no local exchange to protect.
const serverUrl = getServerUrl();
if (serverUrl) {
  const { createWebSocketTransport } = await import('@/client/wsTransport');
  serverTransport = createWebSocketTransport(serverUrl);
  useLock.setState({ state: 'owner' });
} else {
  acquire(false);
}
startVitals();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary label="PULSE">
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
