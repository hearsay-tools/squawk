# Cockpit browser E2E (`packages/web/e2e/`)

Wait discipline, raw run-seed bans, and fixture-server startup rules are enforced by `packages/web/src/test/e2e-wait-discipline.test.ts`, `packages/web/src/test/fixture-server-start.test.ts`, `packages/web/src/test/fixture-server-stop.test.ts`, and `cez/e2e-raw-run-seed`. CI sharding and local runner internals live in `.ai/scripts/e2e.sh`, `.ai/scripts/e2e-lanes.mjs`, and `docs/sdlc/ci.md`.

## Wait primitives and seam rules

- Use the repo wait helpers (`waitForValue`, `waitForStable`, `waitForSettledSample`, `dismissWithEscape`, `settleVisual`) from `packages/web/e2e/agent-browser.ts` rather than arbitrary sleeps.
- **Radix Escape focus-return race:** Closing a Radix dialog/popover with Escape returns focus asynchronously (`setTimeout(0)`); use `dismissWithEscape` instead of reading `activeElement` immediately.
- **Server-read fixtures:** Always resolve paths via `servedRoot()` (never `import.meta.dirname`) when writing fixture files the served server reads.
- **Dry-run tasks:** Set `CEZ_MOCK_NUDGE_REPLY=plain` when a spec tests dry-run task completion without nudge loops.
- **Tabs:** Use `browser.newTab()` rather than raw CDP `Target.createTarget` so session cleanup tracks every tab.
- **Drag-and-drop (`dnd-kit`):** Avoid pointer/focus races using the shared helpers (`dragHeld`, `liftWithSpace`, `pressAndHear`).
- **Manual UI inspection:** Use `node .ai/scripts/qa-fixture.mjs` to boot a seeded cockpit for visual QA.

## Browser seam limits

- DPR scale factor cannot reliably change mid-page after load; set viewport/scale before navigation.
- Sandboxed opaque iframes (`HtmlReportFrame`) block popups and cross-frame DOM queries.
- `evaluate` returns JSON-serializable values only.
- Synthetic CDP `hover` does not reliably trigger CSS `:hover` on inline wrapping text without `--blink-settings=primaryHoverType=2`.
- Wheel events update `scrollTop` asynchronously relative to input dispatch.

## Failure triage and flake evidence

- **Inspecting failure bundles:** Read `probe.json`, layout captures (`recordLayout`), and live topic logs (`watchLiveTopic` + `live-trace.ndjson`).
- **Flake fixes require evidence:** Every flake fix or retry PR must include either a CI failure bundle or a local reproduction (`repeat-e2e.yml` dispatch or local delayed-route / file-gate race forcing). State the failing spec, failure rate before/after, and root cause.
- **Spec-owned servers:** Always use `--port 0`, `spawnFixtureServer`, `waitForFixtureServer`, and `stopFixtureServer`, and declare `// fixture-server starts: N` immediately after imports (see [fixture-server.md](fixture-server.md)).
