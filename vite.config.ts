/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath, URL } from 'node:url';

// GitHub Pages serves the app from /<repo-name>/. Locally and in tests we use '/'.
const base = process.env.PULSE_BASE ?? '/';
// Benchmarks: `npm run bench` (cross-platform via npm's script name) or BENCH=1.
const isBench = Boolean(process.env.BENCH) || process.env.npm_lifecycle_event === 'bench';

/**
 * Content Security Policy for production builds. GitHub Pages can't send headers, so it is
 * injected as a <meta> tag (frame-ancestors can't be set this way; see docs/SECURITY.md).
 * Scripts only from our own origin; network only to the exchange, the Coinbase feed and Devnet RPC.
 */
function csp(): Plugin {
  const server = process.env.VITE_PULSE_SERVER_URL;
  const connect = ["'self'", 'wss://ws-feed.exchange.coinbase.com', 'https://api.devnet.solana.com'];
  if (server) connect.push(new URL(server).origin.replace(/^http/, 'ws'));
  const policy = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'", // React style={{}} attributes (depth bars, chart sizing)
    "img-src 'self' data:", // wallet icons are data: URIs supplied by the wallet
    "font-src 'self'",
    `connect-src ${connect.join(' ')}`,
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
  return {
    name: 'pulse-csp',
    apply: 'build',
    transformIndexHtml: (html) => html.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="${policy}" />`),
  };
}

export default defineConfig({
  base,
  plugins: [react(), tailwindcss(), csp()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    sourcemap: true,
    rollupOptions: {
      output: {
        // Long-lived vendor chunks: these change far less often than app code,
        // so returning visitors keep them cached across deploys.
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('lightweight-charts') || id.includes('fancy-canvas')) return 'charts';
          // Wallet discovery is tiny and needed by the navbar; the Solana SDK is large and lazy.
          if (id.includes('@wallet-standard')) return 'wallet-standard';
          if (id.includes('@solana') || id.includes('@noble')) return 'solana';
          // Only the server-mode WebSocket transport (lazy) and the worker use zod: keep it out of
          // the shared vendor chunk, which every page loads on first paint.
          if (id.includes('/zod/')) return 'zod';
          if (id.includes('react-router')) return 'router';
          if (id.includes('react-dom') || id.includes('/react/') || id.includes('scheduler')) return 'react';
          return 'vendor';
        },
      },
    },
  },
  test: {
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    // Benchmarks are opt-in (BENCH=1) so the normal suite stays fast.
    include: isBench ? ['src/**/*.bench.ts', 'server/**/*.bench.ts'] : ['src/**/*.test.{ts,tsx}', 'server/**/*.test.ts'],
    testTimeout: 30_000,
    environment: isBench ? 'node' : 'jsdom',
    coverage: { provider: 'v8', include: ['src/**'], exclude: ['src/test/**', '**/*.test.*'] },
  },
});
