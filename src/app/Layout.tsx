import { Suspense, useEffect, useState } from 'react';
import { Link, NavLink, Outlet, ScrollRestoration, useLocation, useNavigate } from 'react-router';
import clsx from 'clsx';
import { useChannel, useConnection } from '@/client/live';
import { onRestingFill } from '@/client/runtime';
import { toast } from '@/ui/toast';
import { usePortfolio } from '@/client/queries';
import { useWallet, watchWallets } from '@/features/wallet/wallet';
import { QuickTradeDialog } from '@/features/markets/MarketCard';
import { Toaster } from '@/ui/toast';
import { Dialog, ErrorBoundary, Kbd, LoadingBlock } from '@/ui/primitives';
import { IconHome, IconLive, IconPortfolio, IconSettings, IconTrophy, IconUpDown, IconWallet, PulseLogo } from '@/ui/icons';
import { formatUsd, shortAddress } from '@/ui/format';
import { useHotkeys } from '@/ui/hooks';
import { SystemPanel, useSystemPanel } from './SystemPanel';

const NAV = [
  { to: '/', label: 'Markets', icon: IconHome, end: true },
  { to: '/live', label: 'Live', icon: IconLive },
  { to: '/updown', label: 'Up/Down', icon: IconUpDown },
  { to: '/portfolio', label: 'Portfolio', icon: IconPortfolio },
  { to: '/leaderboard', label: 'Leaderboard', icon: IconTrophy },
];

export function Layout() {
  const [shortcuts, setShortcuts] = useState(false);
  const openSystem = useSystemPanel((s) => s.set);
  const navigate = useNavigate();
  const location = useLocation();
  // Prices are needed on every page (headers, cards, tickets), so the ticker stream is app-wide.
  // Subscribing only from the home page froze market-page prices after navigating away from it.
  useChannel('ticker');

  // Resting limit orders fill while you're on another page: tell the trader (polite live region).
  useEffect(
    () =>
      onRestingFill(({ order: o, newlyFilled }) =>
        toast({
          kind: o.status === 'FILLED' ? 'success' : 'info',
          title: o.status === 'FILLED' ? 'Limit order filled' : 'Limit order partially filled',
          body: `${o.side === 'BUY' ? 'Bought' : 'Sold'} ${newlyFilled} ${o.outcome} @ ${o.price}¢ · ${o.filledShares}/${o.shares} filled`,
        }),
      ),
    [],
  );

  useEffect(() => {
    const off = watchWallets();
    void useWallet.getState().restoreSession();
    return off;
  }, []);

  // Move focus to the main region on navigation so screen-reader and keyboard users land on new content.
  useEffect(() => {
    document.getElementById('main')?.focus({ preventScroll: true });
  }, [location.pathname]);

  useHotkeys({
    '?': () => setShortcuts(true),
    '`': () => openSystem(true),
    g: () => navigate('/'),
    p: () => navigate('/portfolio'),
  });

  return (
    <div className="min-h-dvh">
      <a href="#main" className="sr-only z-50 rounded-md bg-accent-strong px-3 text-white py-2 focus:not-sr-only focus:fixed focus:left-3 focus:top-3">
        Skip to content
      </a>
      <SimBanner />
      <Navbar />
      <ConnectionBanner />
      <main id="main" tabIndex={-1} className="outline-none">
        <ErrorBoundary label="This page">
          <Suspense fallback={<div className="mx-auto max-w-7xl px-4 pt-6"><LoadingBlock rows={6} /></div>}>
            <Outlet />
          </Suspense>
        </ErrorBoundary>
      </main>
      <Footer onShortcuts={() => setShortcuts(true)} />
      <BottomNav />
      <QuickTradeDialog />
      <SystemPanel />
      <ShortcutsDialog open={shortcuts} onClose={() => setShortcuts(false)} />
      <Toaster />
      <ScrollRestoration />
    </div>
  );
}

function SimBanner() {
  const { mode } = useConnection();
  return (
    <div className="border-b border-warn/20 bg-warn/[0.07] px-4 py-1.5 text-center text-[11px] text-warn">
      {mode === 'server' ? 'Shared PULSE server · multi-user · demo USDC, no real money · bots add liquidity.' : 'Demo mode: the exchange runs in your browser · demo USDC, no real money · bots provide liquidity.'}{' '}
      <Link to="/about" className="font-semibold underline underline-offset-2">
        About this demo
      </Link>
    </div>
  );
}

function Navbar() {
  const { data: cash } = usePortfolio((p) => p.account.cashMicro);
  const { data: value } = usePortfolio((p) => p.totals.totalValueMicro);
  const account = useWallet((s) => s.account);
  const session = useWallet((s) => s.session);
  const openSystem = useSystemPanel((s) => s.set);
  return (
    <header className="sticky top-0 z-30 border-b border-line bg-bg/85 backdrop-blur supports-[backdrop-filter]:bg-bg/70">
      <div className="mx-auto flex h-14 max-w-7xl items-center gap-4 px-4">
        <Link to="/" className="flex items-center gap-2 font-bold tracking-tight" aria-label="PULSE home">
          <PulseLogo className="size-7" />
          <span className="text-lg">PULSE</span>
        </Link>
        <nav aria-label="Main" className="ml-4 hidden items-center gap-1 md:flex">
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              end={n.end ?? false}
              className={({ isActive }) => clsx('rounded-lg px-3 py-1.5 text-sm font-medium transition-colors', isActive ? 'bg-surface-2 text-text' : 'text-muted hover:text-text')}
            >
              {n.label}
            </NavLink>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-2">
          <ConnectionDot />
          {typeof value === 'number' && typeof cash === 'number' && (
            <>
              <Link to="/portfolio" className="hidden text-right sm:block" aria-label={`Portfolio ${formatUsd(value)}, cash ${formatUsd(cash)}`}>
                <span className="block text-[10px] uppercase tracking-wide text-faint">Portfolio</span>
                <span className="tabular block text-sm font-semibold">{formatUsd(value)}</span>
              </Link>
              <Link to="/portfolio" className="hidden rounded-lg bg-surface-2 px-3 py-1.5 text-right sm:block" aria-hidden="true" tabIndex={-1}>
                <span className="block text-[10px] uppercase tracking-wide text-faint">Cash</span>
                <span className="tabular block text-sm font-semibold text-yes">{formatUsd(cash)}</span>
              </Link>
            </>
          )}
          <NavLink to="/wallet" aria-label={account ? `Wallet ${shortAddress(account.address)}${session ? ', signed in' : ''}` : 'Connect wallet'} className={({ isActive }) => clsx('flex h-9 items-center gap-2 rounded-lg border px-3 text-sm font-semibold', isActive ? 'border-accent' : 'border-line hover:border-line-strong')}>
            <IconWallet className="size-4" />
            <span className="hidden sm:inline">{account ? shortAddress(account.address) : 'Connect'}</span>
            {session && <span className="size-1.5 rounded-full bg-yes" aria-hidden="true" />}
          </NavLink>
          <button type="button" onClick={() => openSystem(true)} className="grid size-9 place-items-center rounded-lg text-muted hover:bg-surface-2 hover:text-text" aria-label="Open system panel">
            <IconSettings className="size-4" />
          </button>
        </div>
      </div>
    </header>
  );
}

function ConnectionDot() {
  const c = useConnection();
  const label = c.state === 'online' ? 'Connected to exchange' : c.state === 'resyncing' ? 'Resyncing' : c.state === 'offline' ? 'Offline' : 'Connecting';
  return (
    <span className="flex items-center gap-1.5 text-xs text-muted" title={label}>
      <span className={clsx('size-2 rounded-full', c.state === 'online' ? 'bg-yes' : c.state === 'offline' ? 'bg-no' : 'animate-pulse bg-warn')} aria-hidden="true" />
      <span className="sr-only lg:not-sr-only">{c.state === 'online' ? 'Live' : label}</span>
    </span>
  );
}

function ConnectionBanner() {
  const c = useConnection();
  if (c.state === 'online' || c.state === 'connecting') return null;
  return (
    <div role="status" className={clsx('px-4 py-2 text-center text-sm font-medium', c.state === 'offline' ? 'bg-no/15 text-no' : 'bg-warn/15 text-warn')}>
      {c.state === 'offline'
        ? c.mode === 'server'
          ? 'Connection to the PULSE server lost. Prices may be stale and trading is paused. Reconnecting automatically…'
          : 'Connection lost. Prices may be stale and trading is paused. Reconnecting restores everything from a fresh snapshot.'
        : 'Reconnected. Resyncing from a fresh snapshot…'}
    </div>
  );
}

function BottomNav() {
  return (
    <nav aria-label="Main" className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t border-line bg-bg/95 pb-[env(safe-area-inset-bottom)] backdrop-blur md:hidden">
      {NAV.slice(0, 4).map((n) => (
        <NavLink key={n.to} to={n.to} end={n.end ?? false} className={({ isActive }) => clsx('flex flex-col items-center gap-0.5 py-2 text-[11px] font-medium', isActive ? 'text-accent-fg' : 'text-muted')}>
          <n.icon className="size-5" />
          {n.label === 'Markets' ? 'Home' : n.label}
        </NavLink>
      ))}
    </nav>
  );
}

function Footer({ onShortcuts }: { onShortcuts: () => void }) {
  return (
    <footer className="mx-auto mb-16 flex max-w-7xl flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-6 text-xs text-faint md:mb-0">
      <p>PULSE · Real-Time Prediction Market Trading Terminal. Simulated trading with demo USDC; no real money.</p>
      <div className="flex gap-4">
        <Link to="/about" className="hover:text-text">
          About & architecture
        </Link>
        <Link to="/settings" className="hover:text-text">
          Settings
        </Link>
        <button type="button" onClick={onShortcuts} className="hover:text-text">
          Keyboard shortcuts <Kbd>?</Kbd>
        </button>
        <a href="https://github.com/Anish2804/pulse-prediction-market" target="_blank" rel="noreferrer" className="hover:text-text">
          Source
        </a>
      </div>
    </footer>
  );
}

function ShortcutsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const rows: [string, string][] = [
    ['/', 'Search markets'],
    ['g', 'Go to markets'],
    ['p', 'Go to portfolio'],
    ['b / s', 'Buy / sell (market page)'],
    ['y / n', 'Yes / no outcome (market page)'],
    ['m / l', 'Market / limit order (market page)'],
    ['a', 'Focus amount (market page)'],
    ['←/→', 'Move between tabs and toggles'],
    ['`', 'System panel'],
    ['Esc', 'Close dialogs'],
  ];
  return (
    <Dialog open={open} onClose={onClose} title="Keyboard shortcuts">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt>
              <Kbd>{k}</Kbd>
            </dt>
            <dd className="text-muted">{v}</dd>
          </div>
        ))}
      </dl>
    </Dialog>
  );
}
