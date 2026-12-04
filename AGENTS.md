# AGENTS.md

Repository: `hearsay-tools/squawk` (upstream `open-mercato/cezar`). Always pass `hearsay-tools/squawk` in `gh` and API calls; never write bare `#N` citations (`hearsay-tools/squawk#N`).

## Rules automated checks cannot enforce

- **Zero config & graceful degradation:** Require no config file, wizard, external DB, or cloud service; degrade quietly on missing tools or read-only home. `.env` is never auto-loaded. Opt-in `HSQ_*` for exposure/cost; automations and workers are opt-out.
- **No compatibility promise:** Change or remove commands, flags, routes, env vars, URLs, or internal formats without aliases or deprecation windows (mark breaks with `!` in PR title). Exception: upgrades must still open or migrate saved runs, transcripts, and home config.
- **Validation:** Use `npm run lint`, `npm run typecheck`, Squeal verdicts (`squeal status --wait 60000 <paths>`; fall back to focused Vitest when Squeal's daemon is unavailable or leaves a result unknown), and `npm run prepr` before opening a PR. Run `node scripts/readers.mjs '<old>' '<new>'` when renaming shared names or defaults.
- **Architecture:** Enforced by 73 `cez/*` rules (`packages/cezar/src/lint/plugin.ts`), `layers.json`, `contract-shims`, `kebab-filenames`, strict TS7, and Vitest guards.

### Dev flow bindings

| Binding | Value |
| --- | --- |
| Default branch | `main` |
| Code host / Tracker / CI | GitHub (`hearsay-tools/squawk`) / GitHub Issues / GitHub Actions |
| Verification | Local: Squeal, else focused npm checks. Full gate in CI: `npm run typecheck`, `npm test -- --shard=N/8 --maxWorkers=4` (N=1..8), `npm run test:unit`, `npm run build`, `npm run test:package`, `npm run test:e2e` |
| Commit convention | Conventional Commits |
| Board | **Cezarion**, org `hearsay-tools`, project #1. Open PRs ready (no `--draft`). |
| Auto-merge | `.ai/skills/auto-merge/check.mjs` & `arm-check.mjs` (every merge is a squash). |
| Code quality | `.ai/skills/check-code-quality/scripts/complexity-gate.mjs` |
| SDLC feedback | `apptension/toolkit-dev` |
| Friction inbox | `node .github/scripts/friction-inbox.cjs post <file>` ([docs/sdlc/friction.md](docs/sdlc/friction.md#friction-inbox)) |
| Delivery skills | `.ai/skills/auto-merge/SKILL.md`, `.ai/skills/land-pr/SKILL.md`, `.ai/skills/check-code-quality/SKILL.md`, `.ai/skills/campaign/SKILL.md` |
| Product vision | `VISION.md` |
