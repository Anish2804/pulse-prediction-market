import { lazy } from 'react';
import { createBrowserRouter, Link } from 'react-router';
import { Layout } from './Layout';
import HomePage from '@/features/markets/HomePage';
import { EmptyState } from '@/ui/primitives';

// Route-level code splitting: the landing page ships in the main chunk; everything else loads on demand.
const MarketPage = lazy(() => import('@/features/market/MarketPage'));
const PortfolioPage = lazy(() => import('@/features/portfolio/PortfolioPage'));
const LeaderboardPage = lazy(() => import('@/features/leaderboard/LeaderboardPage'));
const WalletPage = lazy(() => import('@/features/wallet/WalletPage'));
const AboutPage = lazy(() => import('@/features/about/AboutPage'));
const SettingsPage = lazy(() => import('@/features/settings/SettingsPage'));
const LivePage = lazy(() => import('@/features/markets/LivePages').then((m) => ({ default: m.LivePage })));
const UpDownPage = lazy(() => import('@/features/markets/LivePages').then((m) => ({ default: m.UpDownPage })));

function NotFound() {
  return (
    <EmptyState
      title="Page not found"
      body="That page doesn’t exist."
      action={
        <Link to="/" className="text-sm font-semibold text-accent-fg hover:underline">
          Go to markets
        </Link>
      }
    />
  );
}

export function createRouter(basename: string) {
  return createBrowserRouter(
    [
      {
        path: '/',
        element: <Layout />,
        children: [
          { index: true, element: <HomePage /> },
          { path: 'market/:slug', element: <MarketPage /> },
          { path: 'live', element: <LivePage /> },
          { path: 'updown', element: <UpDownPage /> },
          { path: 'portfolio', element: <PortfolioPage /> },
          { path: 'activity', element: <PortfolioPage /> },
          { path: 'leaderboard', element: <LeaderboardPage /> },
          { path: 'wallet', element: <WalletPage /> },
          { path: 'about', element: <AboutPage /> },
          { path: 'settings', element: <SettingsPage /> },
          { path: '*', element: <NotFound /> },
        ],
      },
    ],
    { basename },
  );
}
