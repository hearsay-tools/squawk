# AGENTS.md

### Issue and PR citations

Specify `hearsay-tools/squawk` in `gh` and API calls (upstream `open-mercato/cezar`). Cite `hearsay-tools/squawk#N`, never `#N`.

### Zero config

No required config file, wizard, external DB or cloud. Degrade quietly on missing tools or read-only home. Never auto-load `.env`. Opt-in `HSQ_*` for exposure/cost; automations and workers are opt-out.

Change or remove commands, flags, routes, env vars, URLs or internal formats without aliases or deprecation windows (mark breaks with `!` in PR title). Upgrades must open or migrate saved runs, transcripts and home config.

### Validation

Outside contributors: use [CONTRIBUTING.md](CONTRIBUTING.md).

Commit. [Record evidence](docs/sdlc/worker-delivery.md#record-delivery-evidence): `npm run prepr -- --static` (commit lowered baselines and repeat), then independent review and `npm run prepr -- --tests-only` in parallel. Both must pass on one SHA before push. Gate merge on review.

Never run tests by hand, [even as a fallback](docs/sdlc/ci.md#squeal-wait-bound). No daemon: `squeal start`. Never loop timed-out waits. Mark bounded test sleeps `// bound: <reason>`. Renaming shared names or defaults: `node scripts/readers.mjs '<old>' '<new>'`.

### Architecture

`cez/*` rules (`packages/cezar/src/lint/plugin.ts`), `layers.json`, `contract-shims`, strict TS7 and Vitest. In `scripts/` and `.ai/scripts/`, use `shellQuote` or argv arrays, never `JSON.stringify` for shell commands.

### Dev flow bindings

| Binding | Value |
| --- | --- |
| Default branch | `main` |
| Code host / Tracker / CI | GitHub (`hearsay-tools/squawk`) / GitHub Issues / GitHub Actions |
| Verification | Full gate in CI: `npm run typecheck`, `npm test -- --shard=N/8 --maxWorkers=4` (N=1..8), `npm run test:unit`, `npm run build`, `npm run test:package`, `npm run test:e2e` |
| Commit convention | Conventional Commits |
| Board | **Cezarion**, org `hearsay-tools`, project #1. Open ready PRs without waiting for review. |
| PR state on open | `ready` |
| In review move | `workflow` |
| Orchestrator branch | `keep` |
| Auto-merge | `off` |
| Squawk merge queue | Use our `auto-merge` skill. Squash only. |
| Code quality | `.ai/skills/check-code-quality/scripts/complexity-gate.mjs` |
| SDLC feedback | `apptension/toolkit-dev` |
| Friction inbox | Post, never file or ask: `node .github/scripts/friction-inbox.cjs post <file>` ([format](docs/sdlc/friction.md#friction-inbox)) |
| Delivery skills | `.ai/skills/{auto-merge,land-pr,check-code-quality,campaign}/SKILL.md` |
| Runner protocol | `AGENT_PROTOCOL.md` |
| Process and decisions | `SDLC.md`, `CODE_REVIEW.md`, `docs/adr/`, `docs/sdlc/regression-proof.md` (bug fixes), `packages/web/e2e/README.md` (e2e tests) |
| Product vision | `VISION.md` |
