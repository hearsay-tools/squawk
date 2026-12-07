# AGENTS.md

### Issue and PR citations

Repository: `hearsay-tools/squawk` (upstream `open-mercato/cezar`). Always pass `hearsay-tools/squawk` in `gh` and API calls; never write bare `#N` citations (`hearsay-tools/squawk#N`).

### Zero config

Require no config file, wizard, external DB, or cloud service; degrade quietly on missing tools or read-only home. `.env` is never auto-loaded. Opt-in `HSQ_*` for exposure/cost; automations and workers are opt-out.

**No compatibility promise:** Change or remove commands, flags, routes, env vars, URLs, or internal formats without aliases or deprecation windows (mark breaks with `!` in PR title). Exception: upgrades must still open or migrate saved runs, transcripts, and home config.

### Validation

Never run a test runner by hand (no daemon: `squeal start`); never loop Squeal waits on timeout ([wait bound](docs/sdlc/ci.md#squeal-wait-bound)). Commit and run `npm run prepr` as the sole pre-PR gate (covers Squeal, lint, typecheck, complexity; CI runs `browser` and the full gate). Document any bounded sleep in wait-discipline tests with `// bound: <reason>`. Run `node scripts/readers.mjs '<old>' '<new>'` when renaming shared names or defaults.

### Architecture

Enforced by `cez/*` rules (`packages/cezar/src/lint/plugin.ts`), `layers.json`, `contract-shims`, `kebab-filenames`, strict TS7, and Vitest guards. Never pass `JSON.stringify` into shell commands in `scripts/` or `.ai/scripts/` either (use `shellQuote` or argv arrays).

### Dev flow bindings

| Binding | Value |
| --- | --- |
| Default branch | `main` |
| Code host / Tracker / CI | GitHub (`hearsay-tools/squawk`) / GitHub Issues / GitHub Actions |
| Verification | Local: Squeal and `npm run prepr`. Full gate in CI: `npm run typecheck`, `npm test -- --shard=N/8 --maxWorkers=4` (N=1..8), `npm run test:unit`, `npm run build`, `npm run test:package`, `npm run test:e2e` |
| Commit convention | Conventional Commits |
| Board | **Cezarion**, org `hearsay-tools`, project #1. Open PRs ready (no `--draft`). |
| Auto-merge | `.ai/skills/auto-merge/check.mjs` & `arm-check.mjs` (every merge is a squash). |
| Code quality | `.ai/skills/check-code-quality/scripts/complexity-gate.mjs` |
| SDLC feedback | `apptension/toolkit-dev` |
| Friction inbox | `node .github/scripts/friction-inbox.cjs post <file>` ([docs/sdlc/friction.md](docs/sdlc/friction.md#friction-inbox)) |
| Delivery skills | `.ai/skills/auto-merge/SKILL.md`, `.ai/skills/land-pr/SKILL.md`, `.ai/skills/check-code-quality/SKILL.md`, `.ai/skills/campaign/SKILL.md` |
| Runner protocol | `AGENT_PROTOCOL.md` |
| Process and decisions | `SDLC.md`, `CODE_REVIEW.md`, `docs/adr/`, `docs/sdlc/regression-proof.md` (bug fixes), `packages/web/e2e/README.md` (e2e tests) |
| Product vision | `VISION.md` |
