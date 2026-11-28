/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath, URL } from 'node:url';

// GitHub Pages serves the app from /<repo-name>/. Locally and in tests we use '/'.
const base = process.env.PULSE_BASE ?? '/';

export default defineConfig({
  base,
  plugins: [react(), tailwindcss()],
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
    include: process.env.BENCH ? ['src/**/*.bench.ts'] : ['src/**/*.test.{ts,tsx}', 'server/**/*.test.ts'],
    testTimeout: 30_000,
    environment: process.env.BENCH ? 'node' : 'jsdom',
    coverage: { provider: 'v8', include: ['src/**'], exclude: ['src/test/**', '**/*.test.*'] },
  },
});
