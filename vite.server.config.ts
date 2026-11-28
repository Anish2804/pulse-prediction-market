/**
 * Bundles the Node server (server/main.ts) into dist-server/main.js. Resolves the `@/` alias so
 * the server reuses the exact engine/core modules the browser runs. npm dependencies stay external.
 */
import { defineConfig } from 'vite';
import { fileURLToPath, URL } from 'node:url';

export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: {
    ssr: 'server/main.ts',
    outDir: 'dist-server',
    target: 'node22',
    sourcemap: true,
    emptyOutDir: true,
    rollupOptions: { output: { format: 'es', entryFileNames: 'main.js' } },
  },
  ssr: { target: 'node' },
});
