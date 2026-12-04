# Browser driver: `agent-browser`

Repo-specific rules for driving the local cockpit with `agent-browser` (standard CLI flags live in `agent-browser --help`).

## Setup and environment

- Install if missing: `npm install -g agent-browser && agent-browser install` (or let `.ai/scripts/test-env-up.sh` verify it).
- Task `TMPDIR` is already socket-safe (<= 58 bytes); do not override `TMPDIR=/tmp`.
- Always pass a unique `--session <name>` per run and target only local URLs (`127.0.0.1` / `localhost`). Close sessions when done (`agent-browser --session <name> close`).

## Non-obvious gotchas

- **No implicit waits:** `agent-browser` does not auto-wait for DOM updates. Wait explicitly on a visible element or state condition in the same `eval` / wait step before reading values.
- **Absolute screenshot paths:** Always pass an absolute path to `screenshot` (relative multi-segment paths can be interpreted as selectors).
- **Theme switching:** Cockpit themes are stored in `localStorage['cez-theme']` (`'dark'` / `'light'`) and toggle the `light` class on `<html>`. After changing `localStorage`, update `document.documentElement.classList.toggle('light', theme === 'light')` or reload before capturing screenshots.
- **CSS `:hover` over CDP:** Synthetic CDP `hover` does not reliably trigger CSS `:hover` on wrapping inline elements without `--blink-settings=primaryHoverType=2` (see `packages/web/e2e/README.md`).
