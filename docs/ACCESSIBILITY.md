# Accessibility

Target: WCAG 2.1 AA.

## Automated results

- **axe-core (in Playwright, WCAG 2.1 A/AA tags): 0 serious or critical violations** on Home, Portfolio, Up/Down, Wallet, About and a live Market page. These run in CI on every push.
- **Lighthouse accessibility: 100** (desktop and mobile).

The first axe run found and drove these fixes:

| Finding | Fix |
|---|---|
| "Faint" text 3.6–4.1:1 on dark surfaces | `--color-faint` `#6b7487 → #8790a4` (≥ 4.84:1 on every surface) |
| Accent text on tinted badge 4.16:1 | separate `--color-accent-fg #a995ff` for text (6.1:1) |
| White on accent button 3.67:1 | primary buttons use `#7354f5` (4.87:1), hover `#6240e0` (6.31:1) |
| Card buttons: visible "Yes 52¢" not in accessible name | visible text kept; context added with `sr-only` ("Buy Yes 52¢: question") |
| Link distinguished by colour only | inline links underlined |
| `role="img"` around focusable chart internals | replaced by `aria-describedby` text description |

## Patterns used

- **Keyboard:** everything is reachable with Tab. Toggles and tabs use roving tabindex with arrow keys. Shortcuts (`/`, `b`, `s`, `y`, `n`, `m`, `l`, `a`, `g`, `p`, `?`) are single keys, ignored while typing. The skip link goes to `#main`, and focus moves to `main` on navigation.
- **Dialogs:** native `<dialog>` with `showModal()`, so you get a focus trap, Esc to close and top-layer stacking for free. Every dialog is labelled and described.
- **Announcements:** fills and info use `role="status"` (polite), failures use `role="alert"`, and validation messages sit in an `aria-live` region tied to the input via `aria-describedby`.
- **Tables:** order book, positions, orders and leaderboard are real `<table>`s with captions and `scope="col"`.
- **Colour is never the only signal:** YES/NO carry labels and ▲/▼, price changes include "up/down" text, and the probability bar has a text label.
- **Motion:** `prefers-reduced-motion` disables flashes and transitions.
- **Numbers:** `tabular-nums` so updating values don't jitter.
- **Mobile:** bottom navigation, ≥ 36 px targets, no horizontal scroll (asserted in E2E).

## Manual checks still recommended

Screen-reader passes with NVDA/VoiceOver, and 200% zoom, were not performed for this release.
