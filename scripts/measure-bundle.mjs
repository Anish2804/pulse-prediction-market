// Measures the JavaScript and CSS the browser downloads before first render:
// the entry script plus every <link rel="modulepreload"> and stylesheet in dist/index.html.
// Usage: npm run build && node scripts/measure-bundle.mjs [label]
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';

const dist = 'dist';
const html = readFileSync(join(dist, 'index.html'), 'utf8');
const refs = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map((m) => m[1].replace(/^.*\/assets\//, 'assets/'));
const files = refs.map((f) => {
  const buf = readFileSync(join(dist, f));
  return { file: f.replace('assets/', ''), bytes: buf.length, gzip: gzipSync(buf, { level: 9 }).length };
});
const sum = (k, ext) => files.filter((f) => f.file.endsWith(ext)).reduce((s, f) => s + f[k], 0);
const lazy = readdirSync(join(dist, 'assets'))
  .filter((f) => f.endsWith('.js') && !files.some((x) => x.file === f))
  .map((f) => ({ file: f, gzip: gzipSync(readFileSync(join(dist, 'assets', f)), { level: 9 }).length, bytes: statSync(join(dist, 'assets', f)).size }))
  .sort((a, b) => b.gzip - a.gzip);
const result = {
  label: process.argv[2] ?? 'current',
  measuredAt: new Date().toISOString(),
  initial: { jsGzipKB: +(sum('gzip', '.js') / 1024).toFixed(1), jsRawKB: +(sum('bytes', '.js') / 1024).toFixed(1), cssGzipKB: +(sum('gzip', '.css') / 1024).toFixed(1), files },
  lazyChunksTop: lazy.slice(0, 8).map((f) => ({ file: f.file, gzipKB: +(f.gzip / 1024).toFixed(1) })),
};
mkdirSync('docs/measurements', { recursive: true });
writeFileSync(`docs/measurements/bundle-${result.label}.json`, JSON.stringify(result, null, 2));
console.log(JSON.stringify({ label: result.label, initial: { jsGzipKB: result.initial.jsGzipKB, jsRawKB: result.initial.jsRawKB, cssGzipKB: result.initial.cssGzipKB }, lazyChunksTop: result.lazyChunksTop }, null, 2));
