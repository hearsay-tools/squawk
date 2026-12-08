# Browser driver: `agent-browser`

Repo-specific rules for driving the local cockpit with `agent-browser` (standard CLI flags live in `agent-browser --help`).

## Setup and environment

- Install if missing: `npm install -g agent-browser && agent-browser install` (or let `.ai/scripts/test-env-up.sh` verify it).
- Task `TMPDIR` is already socket-safe (<= 58 bytes); do not override `TMPDIR=/tmp`.
- Always pass a unique `--session <name>` per run and target only local URLs (`127.0.0.1` / `localhost`). Close sessions when done (`agent-browser --session <name> close`).

## Non-obvious gotchas

- **No implicit waits:** `agent-browser` does not auto-wait for DOM updates. Poll for the target state and read the value inside the same page expression (`eval` / `waitForFunction`) so the page cannot change between a wait and a separate read request.
- **Absolute screenshot paths:** Always pass an absolute path to `screenshot` (relative multi-segment paths can be interpreted as selectors).
- **Theme switching:** Cockpit themes are stored in `localStorage['cez-theme']` (`'dark'`, `'light'`, or `'system'`, which resolves via `matchMedia('(prefers-color-scheme: light)')`) and toggle the `light` class on `<html>`. After changing `localStorage`, reload the page (or compute `isLight = theme === 'light' || (theme === 'system' && matchMedia('(prefers-color-scheme: light)').matches)` and apply `document.documentElement.classList.toggle('light', isLight)`) before capturing screenshots. `agent-browser set media light` changes nothing unless the key is `'system'`. Before a capture, wait until no `CSSTransition` in `document.getAnimations()` sits on a rendered element (`target.checkVisibility({ contentVisibilityAuto: true })`), or colours are caught half-way. Do not wait for every transition: one on a transcript row in a skipped `content-visibility: auto` subtree stays running until the row is shown again. The expression is `VISIBLE_TRANSITIONS_ENDED` in `packages/web/e2e/visual-ready.ts`; in a spec, call `waitForVisibleTransitions(browser)` (`packages/web/e2e/README.md` § Checking a UI change by hand).
- **CSS `:hover` over CDP:** Synthetic CDP `hover` does not reliably trigger CSS `:hover` on wrapping inline elements without `--blink-settings=primaryHoverType=2`.
