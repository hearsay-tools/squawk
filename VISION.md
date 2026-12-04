# Product vision

## Purpose

Squawk (`hsq`) is a local, zero-config orchestrator and browser cockpit for running parallel AI coding agents in isolated git worktrees under the user's own CLI logins and local files — no Squawk account, cloud backend, or external database.

Architecturally, Squawk is moving toward a small core with features as plugins ([.ai/specs/2026-11-18-plugin-core-roadmap.md](.ai/specs/2026-11-18-plugin-core-roadmap.md)): a compact run engine, open registries, and a typed lifecycle — while staying an orchestrator over external agent CLIs and remote machines the user controls.

## Users

- **Solo developers and small teams:** Run coding agents in parallel under existing CLI subscriptions without sending code or keys to a SaaS.
- **VPS / always-on host operators:** Drain backlogs, steer sessions, and review diffs remotely from laptop or phone.
- **Teams with shared workflows:** Share portable YAML workflows and runner-native skills across repos.
- **Runner and plugin authors:** Extend Squawk through `@hearsay-tools/squawk/plugin` (today `<config>/plugins/`; package install waits for a trust model).

## Principles

1. **Zero config and graceful degradation.** Core and built-in plugins require no config file, external DB, system library, or native addon. Anything needing config, system libraries, external services, or feature-specific runtime deps ships as an external plugin. Missing CLIs or broken external plugins degrade to a smaller working cockpit.
2. **Small core, one plugin API.** Keep `core` minimal ([ADR 0065](docs/adr/0065-define-the-core-by-a-layer-map.md)). Built-ins use the same plugin API as external plugins; add no speculative plugin hook before a first-party feature uses it.
3. **Orchestrate native CLIs.** Delegate model loops and skill discovery/storage to each runner's CLI and account home ([ADR 0066](docs/adr/0066-use-runner-native-skills.md)). Keep accounts in core.
4. **Human control over landing and trust.** Isolate tasks in worktrees. Keep auto-merge off by default. Host-folder plugins stay under host-operator filesystem trust ([ADR 0070](docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md)); never let a remote cockpit session install or toggle plugins.
5. **Protect saved state; evolve interfaces freely.** Upgrades must open or migrate saved runs, transcripts, and home config. Pre-package-install plugin APIs and all commands/routes/env vars may change without compatibility windows.
6. **Incremental, measured change.** Ship small slices that keep `main` usable at defaults, shrink baselines, and enforce rules with types and lint rather than prose.

## Out of scope

- An in-house LLM or model loop.
- Hosted SaaS, user accounts, or external databases.
- A Squawk-owned skill catalog or worktree skill installer.
- Pluggable run storage (stays one SQLite store behind typed ports).
- Big-bang rewrites or speculative plugin APIs.
- Untrusted external React components inside the cockpit bundle.
- Project-scoped plugins, remote UI plugin installation, or npm/git plugin installs before a trust gate.
- Unconditional auto-merge.
