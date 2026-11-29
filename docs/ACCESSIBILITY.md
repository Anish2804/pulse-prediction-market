# Accessibility

Target: WCAG 2.2 AA where applicable.

## What was tested

| Check | Result |
|---|---|
| axe-core (WCAG 2.0/2.1 A and AA rules) in Playwright on Home, Portfolio, Up/Down, Wallet, About, Settings, Leaderboard, Live and a live market page | **0 serious or critical violations**, enforced in CI |
| Lighthouse accessibility (3 runs, desktop and mobile) | 100 |
| Keyboard-only order flow (E2E) | shortcut focuses the amount → Enter submits → focus lands on **Confirm** → Enter confirms → Escape closes |
| Mobile layout at Pixel 7 size (E2E) | bottom navigation, no horizontal scroll, ticket usable |
| Screen readers (NVDA / VoiceOver) | **Not performed.** Needs a manual pass. |
| 200% zoom / reflow | Not formally tested. |

## Issues found and fixed

| Finding | Fix |
|---|---|
| "Faint" text 3.6–4.1:1 | `--color-faint` → `#8790a4` (≥ 4.84:1 on every surface) |
| Accent text on tinted badges 4.16:1 | separate `--color-accent-fg #a995ff` (6.1:1) |
| White on accent buttons 3.67:1 | primary uses `#7354f5` (4.87:1) |
| Card buttons: visible "Yes 52¢" not in the accessible name (breaks voice control) | visible text kept, context added with `sr-only` |
| Link distinguished by colour only | inline links underlined |
| `role="img"` around focusable chart internals | replaced by a text description (`aria-describedby`) |
| Confirm dialog put focus on "close", so Enter cancelled | dialogs move focus to their marked primary action after `showModal()` |
| Mobile wallet link had no name; vague "Learn more" | `aria-label`; descriptive link text |

## Patterns

- **Keyboard:** everything is reachable with Tab. Toggles and tabs use roving tabindex with arrow keys. Single-key shortcuts (`/ a b s y n m l g p ? \``) are ignored while typing or when a dialog is open. There's a skip link, and focus moves to `main` on navigation.
- **Dialogs:** native `<dialog>` + `showModal()` (focus trap, Escape, top layer), labelled and described, with initial focus on the primary action.
- **Live updates:** fills and info toasts use `role="status"`; failures use `role="alert"`; validation messages sit in an `aria-live` region referenced by `aria-describedby`. Prices don't announce on every tick (that would be noise).
- **Charts:** a text summary for screen readers; all chart information is also in tables (order book, trades) and in the stats strip. The depth chart has an `sr-only` summary.
- **Tables:** real `<table>` with captions and `scope`.
- **Colour is never the only signal:** YES/NO carry labels and ▲/▼, price changes include "up/down", and probability bars have text labels.
- **Motion:** `prefers-reduced-motion` disables flashes and transitions.
- **Numbers:** `tabular-nums` so updating values don't jitter.
