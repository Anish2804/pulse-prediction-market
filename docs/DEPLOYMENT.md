# Deployment

## Hosting

Static site on **GitHub Pages**: `https://anish2804.github.io/pulse-prediction-market/`.

There is no server: the exchange runs in the visitor's browser. External calls are only Coinbase's public market-data WebSocket (no key), Solana's public Devnet RPC (no key), and the visitor's own wallet extension.

## Pipeline (`.github/workflows/ci.yml`)

```mermaid
flowchart LR
  push[push / PR] --> v[verify job]
  v --> t1[npm ci] --> t2[typecheck] --> t3[lint] --> t4[unit + coverage] --> t5[Playwright Chromium] --> t6[E2E vs production build]
  t6 -->|main only| d[deploy job]
  d --> b[build with PULSE_BASE=/pulse-prediction-market/] --> f[cp index.html 404.html] --> p[upload-pages-artifact] --> dp[deploy-pages]
```

- `PULSE_BASE` sets Vite's `base` and the router `basename` so assets and routes work under the repo sub-path.
- `404.html` is a copy of `index.html`, so deep links like `/market/<slug>` load the SPA (GitHub Pages serves 404.html for unknown paths).
- Deploy runs only on `main` after all checks pass; PRs run checks only.
- A Playwright report is uploaded as an artifact when E2E fails.

## One-time setup

Repository → Settings → Pages → *Build and deployment* → Source: **GitHub Actions**. (Done with `gh api` during initial setup.)

## Local production preview

```bash
npm run build && npm run preview        # http://localhost:4173
PULSE_BASE=/pulse-prediction-market/ npm run build   # same build CI deploys
```

## Rollback

Re-run the deploy job of a previous successful commit from the Actions tab, or `git revert` and push.
