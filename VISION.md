# Product vision

## Purpose

Squawk (`hsq`) is a local, zero-config orchestrator and browser cockpit for running parallel AI coding agents in isolated git worktrees.

It solves the gap between opaque single-terminal CLI runs and hosted cloud coding products:
- Agents run under the user's own CLI logins (`claude`, `codex`, `opencode`, `pi`, `omp`, `antigravity`, or a mix per workflow step), `gh` auth, and local files — with no Squawk account, no cloud backend, and no external database server.
- Tasks queue, run in parallel in isolated worktrees, stream live events, and leave reviewable diffs on branches.
- Leaving Squawk on a VPS or dedicated box turns it into an always-on coding host driven from a laptop or phone.

Architecturally, Squawk is evolving toward a small core with features built as plugins (the shape of `pi`, tracked in [.ai/specs/2026-11-18-plugin-core-roadmap.md](.ai/specs/2026-11-18-plugin-core-roadmap.md)): a compact run engine, open registries, and a typed lifecycle — while remaining an orchestrator over external agent CLIs rather than becoming an agent itself.

The roadmap also plans remote execution: tasks that run on other machines the user controls, driven from one place.

## Users

- **Solo developers and small teams:** Run several coding agents in parallel under existing CLI subscriptions without sending code or API keys to a third-party SaaS.
- **VPS / always-on host operators:** Keep Squawk running on a server to drain backlogs, monitor live work, steer sessions, manage accounts and settings remotely (when granted on the host), and review diffs from a laptop or phone.
- **Teams with shared workflows:** Orchestrate multiple repositories in one cockpit using portable YAML workflows and each runner's native skills and conventions.
- **Runner and plugin authors:** Add runners, agent tools, wait kinds, workflow step kinds, CLI commands, and features through the plugin API (`@hearsay-tools/squawk/plugin`) without forking the core. Host operators install plugin packages from the cockpit or with `hsq plugins install`, or place folders in `<config>/plugins/`.

## Principles

1. **Zero config, minimal dependencies, and graceful degradation.** Core and built-in plugins ship inside `@hearsay-tools/squawk` with no required config file, wizard, API key, external database, system library, or native dependency beyond Node and the user's existing local CLIs (`git`, `gh`, runner CLIs). Discover what exists or provide a working default, and never trade a working default for a knob. Anything that requires configuration to work, a system library, an external service, or feature-specific dependencies — including first-party features — ships as an external plugin installed outside `@hearsay-tools/squawk` (with `hsq plugins install`, or as a folder in `<config>/plugins/`). A missing CLI, absent `gh`, read-only home, or misconfigured or broken external plugin degrades to a smaller working cockpit instead of failing boot.
2. **Small core, open seams, one API.** Keep `core` limited to what every task needs ([packages/cezar/src/lint/layers.json](packages/cezar/src/lint/layers.json), [ADR 0065](docs/adr/0065-define-the-core-by-a-layer-map.md)). Built-in features use the same plugin API as external plugins — no private core hooks, and no plugin API designed before a first-party feature moves onto it.
3. **Orchestrate native CLIs; do not duplicate them.** Delegate model loops and skill discovery, storage, and expansion to each runner's native CLI and account home ([ADR 0066](docs/adr/0066-use-runner-native-skills.md)). Keep accounts in core so any runner plugin works with account switching and usage-limit holds without a competing plugin.
4. **Human control over landing and trust.** Isolate each task in its own git worktree and branch. Keep auto-merge off by default; require explicit opt-in plus current-head CI and GitHub rules before merging. Keep host-folder plugins under host-operator filesystem trust ([ADR 0070](docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md)); a cockpit installs, updates or removes a plugin only with `settingsAdmin` — a local cockpit, or a remote one that the host operator granted — and only after a review that shows who made it ([ADR 0092](docs/adr/0092-install-plugins-from-the-cockpit.md)).
5. **Protect saved state; evolve interfaces freely.** Upgrades must keep opening or migrating saved runs, transcripts, and home configuration. Commands, flags, routes, environment variables, URLs, and unstable plugin entries may change or be removed without aliases or deprecation windows. The stable plugin entries follow semver ([ADR 0087](docs/adr/0087-installable-plugins.md)).
6. **Incremental, measured change over rewrites.** Open existing seams one slice at a time, shrink explicit baselines, keep `main` usable at shipped defaults after every slice, and enforce architectural rules with types and lint rather than prose.

## Out of scope

- **An in-house LLM or model loop.** Squawk orchestrates external agent CLIs; it does not implement its own model loop or compete with the runners it drives.
- **A hosted SaaS, cloud user accounts, or an external database server.** State stays local in embedded SQLite (`runs.db`), append-only NDJSON logs, and Markdown journals. Planned remote execution uses machines the user controls and adds no Squawk service.
- **A Squawk-owned skill catalog or worktree skill installer.** Runners own their own skills ([ADR 0066](docs/adr/0066-use-runner-native-skills.md)).
- **Pluggable run storage.** The run store stays one SQLite store behind typed ports, not a plugin seam.
- **Big-bang rewrites or speculative plugin APIs.** No rewrite from scratch, and no extension hook added before a first-party feature uses it.
- **Untrusted UI code in the cockpit page.** HTML that an agent writes renders only in a sandboxed frame ([ADR 0057](docs/adr/0057-run-report-scripts-in-a-nested-opaque-frame.md)). A plugin that the host operator installs may ship cockpit screens as browser modules built on the cockpit UI kit; that code runs in the cockpit page under the same host-operator trust as the plugin's server code ([ADR 0070](docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md)). Small cockpit items stay data that the cockpit draws ([ADR 0082](docs/adr/0082-cockpit-items.md)). Screen code from a project, or from a remote cockpit session without `settingsAdmin`, stays out.
- **Project-scoped plugins.** Plugins belong to the host, not to a repository ([ADR 0087](docs/adr/0087-installable-plugins.md)).
- **A Squawk plugin marketplace service.** Discovery reads the public npm and GitHub search from the user's host. Squawk hosts no catalog, ratings or reviews ([ADR 0092](docs/adr/0092-install-plugins-from-the-cockpit.md)).
- **Unconditional auto-merge.** Merging stays opt-in and gated on passing checks and repository rules.
