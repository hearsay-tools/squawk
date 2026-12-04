# AGENTS.md — working in this repository

Squawk (`hsq`) runs parallel coding agents through a local CLI and browser cockpit. Architecture decisions live in [docs/adr/](docs/adr/). Put new agent rules in the narrowest doc their tasks already read ([docs/sdlc/friction.md § Where a new agent rule goes](docs/sdlc/friction.md#where-a-new-agent-rule-goes)); `.github/scripts/agents-md-budget.test.cjs` ratchets this file's byte budget down.

## Repositories and citations

This fork is `hearsay-tools/squawk` (formerly `hearsay-tools/cezarion`); upstream is `open-mercato/cezar`. Always pass `hearsay-tools/squawk` in `gh`, API and board calls. Never write a bare `#N` citation (`check-citations.cjs` fails it); use `hearsay-tools/squawk#N` or `open-mercato/cezar#N`.

## Core product rules

- **Zero config.** Require no user-created config file, wizard, external DB or cloud service. Discover or default; degrade quietly on missing tools or read-only home. State may be written, never required (`.env` is never auto-loaded). Features that widen exposure/cost use opt-in `HSQ_*` flags; [automations](docs/areas/automations.md) and [workers](docs/adr/0058-task-workers.md) are opt-out. Never trade a working default for a knob. See [docs/migration.md](docs/migration.md) before resetting a home (`config.json.bak` restores deleted `config.json`).
- **No compatibility promise.** Change or remove any command, flag, route, env var, URL or format without aliases, fallbacks or deprecation windows unless asked; mark a break with `!` in the PR title. Exception: upgrades still open or migrate saved runs, transcripts and home config.
- **Changing working behavior.** Follow [CODE_REVIEW.md § Changing working behavior](CODE_REVIEW.md#changing-working-behavior) and the [spec case tables](.ai/specs/TEMPLATE.md#case-tables). Run `node scripts/readers.mjs '<old>' '<new>'` when changing a shared name, value or default.

## Task routing

Read the matching doc before changing an area:

| Area | Read first |
| --- | --- |
| CLI entry, subcommands, flags | [docs/areas/cli.md](docs/areas/cli.md) |
| Remote hosts (`hsq host`, gateway, `/h/<hostId>`) | [docs/areas/hosts.md](docs/areas/hosts.md) |
| Runners, event streams, parity | [docs/areas/runners.md](docs/areas/runners.md), [AGENT_PROTOCOL.md](AGENT_PROTOCOL.md) |
| HTTP API routes, schemas, payloads | [docs/areas/http-api.md](docs/areas/http-api.md) |
| Packages, workspace boundaries | [docs/areas/packages.md](docs/areas/packages.md) |
| Real-time events (SSE / WebSocket topics) | [docs/areas/realtime-events.md](docs/areas/realtime-events.md) |
| Workspace registry / per-user home | [docs/areas/workspace-registry.md](docs/areas/workspace-registry.md) |
| Project-scoped routes & migration | [docs/areas/project-routes.md](docs/areas/project-routes.md) |
| Git / worktree logic, stacked branches | [docs/areas/git-worktree.md](docs/areas/git-worktree.md) |
| GitHub integration & PR waits | [docs/areas/github.md](docs/areas/github.md) |
| Automations (GitHub polls & schedules) | [docs/areas/automations.md](docs/areas/automations.md) |
| Workflows (YAML steps, retries) | [docs/areas/workflows.md](docs/areas/workflows.md) |
| Pending asks (`cezar_ask`, ask card) | [docs/areas/pending-asks.md](docs/areas/pending-asks.md) |
| Skills (runner-native discovery) | [docs/areas/skills.md](docs/areas/skills.md) |
| Runs store & migrations | [docs/areas/runs-store.md](docs/areas/runs-store.md) |
| Task handoff journal | [docs/areas/handoff-journal.md](docs/areas/handoff-journal.md) |
| Cockpit web UI & E2E | [docs/areas/web-ui.md](docs/areas/web-ui.md), [packages/web/e2e/README.md](packages/web/e2e/README.md) |
| Agent config files | [docs/areas/agent-config.md](docs/areas/agent-config.md) |
| Labels, claims, QA gate, landing | [SDLC.md](SDLC.md) |
| Code review & severity | [CODE_REVIEW.md](CODE_REVIEW.md) |
| CI & lint rules | [docs/sdlc/ci.md](docs/sdlc/ci.md), [docs/sdlc/lint.md](docs/sdlc/lint.md) |

## Validation

- Squeal runs unit tests and oxlint automatically after edits; never run a test runner by hand. Read Squeal verdicts (`squeal status --wait 60000 <paths>`, `squeal why '<check>' --include-logs`, `squeal retry <file> --reason load`, `squeal proof` for [red proofs](docs/sdlc/regression-proof.md)). Follow the [wait bound](docs/sdlc/ci.md#squeal-wait-bound).
- CI owns full sharded test suites, `npm run test:package`, parity, and browser E2E.
- Before opening a PR: finish the reader sweep, commit, then run `npm run prepr`, check code quality, and check auto-merge eligibility.

### Dev flow bindings

| Binding | Value |
|---|---|
| Product vision | `VISION.md` |
| Code conventions | `CONVENTIONS.md` |
| Default branch | `main` |
| Branching model | GitHub flow — feature branches off `main`, pull requests based on `main` |
| Code host | GitHub |
| CI provider | GitHub Actions |
| Issue tracker | GitHub Issues |
| Verification | Local: Squeal, else focused npm checks. Full gate in CI: `npm run typecheck`, `npm test -- --shard=N/8 --maxWorkers=4` (N=1..8), `npm run test:unit`, `npm run build`, `npm run test:package`, `npm run test:e2e` |
| Automated reviewer | CodeRabbit, Codex apps; threads block merge (`.github/scripts/review-apps.cjs`). |
| Commit convention | Conventional Commits |
| Specs and plans | `.ai/specs/` (`YYYY-MM-DD-<slug>.md`; plans end in `-plan.md`) |
| Board | **Cezarion**, org `hearsay-tools`, project #1. Open PRs ready (no `--draft`). `pr-readiness.yml` syncs In review vs In progress; never move cards to In review by hand. Dispatch `PR Readiness` after a manual thread change. Initial claim moves the issue to In progress. |
| Auto-merge | Read `.ai/skills/auto-merge/SKILL.md` before opening a PR into `main` and after each push/CI/review round. Every merge is a squash. |
| Code quality | Read `.ai/skills/check-code-quality/SKILL.md` for quality metrics and before opening a PR. |
| Design track label | `friction-design` forces `/dev-flow` Design Track ([docs/sdlc/friction.md § Handling automations](docs/sdlc/friction.md#handling-automations)). |
| Task orchestrator | Squawk |
| SDLC feedback | `apptension/toolkit-dev` |
| Friction inbox | Post friction findings, never file them: [docs/sdlc/friction.md § Friction inbox](docs/sdlc/friction.md#friction-inbox) |
