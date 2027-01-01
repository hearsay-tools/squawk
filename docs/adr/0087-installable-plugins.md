# Installable plugin packages, trust gate, and stable plugin entries

> **Status:** Accepted (product decisions 2026-12-21; delivered by epic hearsay-tools/squawk#5661).

Design spec: [installable plugins spec](../../.ai/specs/2026-12-21-installable-plugins.md) (epic hearsay-tools/squawk#5661, spec issue hearsay-tools/squawk#5662). Amends [ADR 0065](0065-define-the-core-by-a-layer-map.md) rule 3 and [ADR 0070](0070-load-host-folder-plugins-and-export-the-runner-kit.md), and preserves the remote-host and trust boundaries of [ADR 0077](0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md), [ADR 0080](0080-share-the-artifact-index-through-the-feature-kit.md), [ADR 0081](0081-expose-the-running-contract-through-mirrored-plugin-subpaths.md), [ADR 0083](0083-plugin-screen-components.md), and [ADR 0085](0085-component-places.md).

## Context

[ADR 0070](0070-load-host-folder-plugins-and-export-the-runner-kit.md) introduced host-folder plugin loading from `<config>/plugins/` and deferred install/update/remove commands, package sources, and a trust gate. [ADR 0080](0080-share-the-artifact-index-through-the-feature-kit.md) and [ADR 0083](0083-plugin-screen-components.md) proved that built Reports (`dist/features/reports/`) already loads and renders from `<config>/plugins/reports/` with no bundled copy and no `node_modules` ancestor (`feature-copy-out.test.ts`, `reports-host-plugin.e2e.ts`).

However, operators still copy built folders by hand, Squawk has no trust check or version check before importing an installed package, `@hearsay-tools/squawk/cockpit-kit/test` is a workspace-only alias rather than a published export, no server-side plugin test kit exists, and no feature has been built from a standalone source tree outside `packages/cezar/src/` and tested against the installed `@hearsay-tools/squawk` tarball.

## Decision

### 1. Package sources, storage layout, and cold management CLI

Squawk manages installed plugin packages through `hsq plugins`:
- **Supported sources (all prebuilt, zero scripts before trust):**
  1. **Prebuilt git** (`git+https://...#ref`, `https://...#ref`, `git@...#ref`, `ssh://...#ref`): remote repositories only. A shallow fetch and checkout with git hooks disabled (`-c core.hooksPath=/dev/null`), recording the exact resolved 40-hex commit SHA. Git URLs carrying credentials (any user name or password on `http://`, `https://`, or `git://`, or a password or non-`git` user name on `ssh://`) are refused without printing the URL or credentials, so secrets are never stored in `plugins.json`, printed, or backed up.
  2. **Local built folder** (`./dir`, `/abs/dir`, `file:./dir`): a copy of its regular files.
  3. **Local tarball** (`./file.tgz`, `/abs/file.tar.gz`, `file:file.tgz`): extracted in-process with traversal, link, and non-regular-file rejection.
  4. **npm registry spec** (`<pkg>[@range]`, `@scope/<pkg>[@range]`): registry packages only, no alias, URL or git spec. Fetched with `npm pack --ignore-scripts` and extracted safely.
  A local source always starts with a path or `file:` (owner decision 2026-12-25). Squawk refuses a bare `file.tgz` and shows `./file.tgz`. `@scope/file.tgz` is an npm package name, as in npm.
- **Storage split (`docs/migration.md`):** Immutable release trees live under `<data>/plugins/<id>/releases/<digest16>/` (excluded from backups); the compact manifest and trust registry lives in `<config>/plugins.json` (written atomically via `HomeStore`, included in `hsq backup`, and refused by the HTTP home-recovery routes). Manual host-folder plugins remain in `<config>/plugins/<name>/`.
- **Single running copy (ADR 0070):** Staging rejects any package that lists `@hearsay-tools/squawk` in `dependencies`/`optionalDependencies` or ships a nested copy in `node_modules/`.
- **Regular files only:** Staging refuses a package with a symlink, FIFO, socket or device anywhere in its tree.
- **Shipped dependencies:** Squawk never runs `npm install`. Runtime `dependencies` ship in the package's `node_modules/`; a package that ships none or only some of them is refused.
- **Commands:** `hsq plugins [--json]` (runtime) lists bundled, installed (source kind, version, ref/commit, trust state, contributions), manual host, and skipped plugins. `hsq plugins install <source> [--yes] [--name <id>]`, `hsq plugins update [<id>] [--yes]`, and `hsq plugins remove <id>` run **cold** so a broken or incompatible plugin never blocks management, and refuse to run inside a Squawk task (`HSQ_TASK_ID` nonblank), matching `hsq mcp token`. Running servers hold process leases under `<data>/plugins/.leases/` (reusing `core/process-stat.ts`, as in `managed-install/cli-storage.ts`), so `update` and `remove` commit `<config>/plugins.json` first and keep any release directory that a live server still uses. The next `install`, `update` or `remove` after that server exits deletes it; boot deletes no release or `.stage-*` folder. `remove` never touches project data, `runs.db`, or saved reports.

### 2. Trust gate, threat model, and boot-time digest verification

- **Zero code before acceptance:** No lifecycle script, git hook, or `import()` executes during staging, manifest inspection, or digest computation.
- **Host-CLI acceptance (refused inside tasks):** `install`, `update`, `remove` and `hsq backup restore plugins.json` refuse to run when `HSQ_TASK_ID` is nonblank. Squawk never imports old-home changes to `plugins.json` because they can introduce trust records without confirmation. This stops a cooperating agent, not a process that clears the variable. It is not a security boundary: [ADR 0092 §2](0092-install-plugins-from-the-cockpit.md) gives same-user processes the trust of the OS user. Outside a task, `install` and `update` print the plugin id, package name, version, source locator (with commit SHA or integrity), `engines.squawk`, entry path, SHA-256 tree digest, and a warning that the plugin runs inside Squawk's Node process with all logins and in the cockpit browser origin. Interactive confirmation (or explicit `--yes` for host scripts; non-TTY without `--yes` fails closed with exit 2) is required before activating the release and recording `trustedAt` + `digest` in `<config>/plugins.json`.
- **Boot-time fail-closed check and ID reservation:** Every runtime `hsq` command boots installed plugins (`cli-dispatch.ts`, `subcommands.ts`), not only `hsq serve`. Before calling `import()` on any managed plugin, `bootRuntime()` validates `<config>/plugins.json` against its strict Zod schema, checks `trustedAt`, checks `engines.squawk`, and recomputes the deterministic SHA-256 regular-file tree digest. Missing, untrusted, tampered, incompatible, or corrupt entries fail closed (`not-trusted`, `trust-mismatch`, `version-mismatch`, `trust-corrupt`) and are skipped while bundled plugins keep booting. An installed plugin that fails a per-plugin check still reserves its id so a hand-copied folder under `<config>/plugins/<id>/` cannot load in its place. Unreferenced directories under `<data>/plugins/` never load.
- **Manual host folders unchanged:** Folders placed directly in `<config>/plugins/<name>/` retain ADR 0070 filesystem trust so existing host-folder operators and fixtures do not break.
- **Zero-config startup:** With no `<config>/plugins.json` and no host plugins, Squawk boots with zero new prompts, created files, child processes, or network calls.
- **What the trust step protects against:**
  - Untrusted install scripts, git hooks, or module code running before the host operator reviews the package metadata and digest.
  - Accidental or non-interactive installs without explicit `--yes`, and cooperating task agents running `hsq plugins install`, `update`, or `remove` inside a Squawk task (`HSQ_TASK_ID` nonblank).
  - Cockpit or HTTP mutation of plugin state, including restoring or accepting `<config>/plugins.json` through `/api/v1/home/recovery/*`. (Amended 2026-12-25 by [ADR 0092](0092-install-plugins-from-the-cockpit.md): a cockpit with `settingsAdmin` can change installed plugins, bound to a reviewed digest. The recovery refusal stays.)
  - Storing, printing, or backing up credentials embedded in a git source URL.
  - Loading an untrusted, tampered, corrupt, or version-mismatched installed package, or shadowing a failed installed plugin with a manual folder under `<config>/plugins/`.
- **What the trust step does not protect against:**
  - Any process running as the same OS user (including an unsandboxed task agent) that writes Squawk's home files directly: dropping a folder into `<config>/plugins/` loads with no trust record (`plugin/loader.ts`), and `<config>/plugins.json` is read as an unsigned plain file (`plugin/trust-store.ts`) using a public SHA-256 tree digest algorithm, so a same-user writer can also rewrite `plugins.json` and `<data>/plugins/`.
  - Runtime isolation or sandboxing of plugin code once loaded. A loaded plugin runs with Squawk's full process permissions on every runtime `hsq` command and in the cockpit browser origin.

### 3. Stable public entries and `engines.squawk` version check

- **Version compatibility:** Every installed package declares `"engines": { "squawk": "<semver range>" }` in `package.json` (never `peerDependencies`, which causes npm v7+ to install a duplicate copy of `@hearsay-tools/squawk`). A pure zero-dependency semver evaluator (`packages/cezar/src/plugin/semver.ts`) checks the range against `readOwnVersion()` at install/update and at every boot before `import()`. A mismatch or missing range skips the plugin (`version-mismatch`) and names the plugin, its declared range, and Squawk's version in stderr and `hsq plugins` (fixed safe text on `/api/v1/health`).
- **Semver stability scope (0.x minor / 1.0+ major):**
  - **Stable:** `@hearsay-tools/squawk/plugin`, `@hearsay-tools/squawk/plugin/feature`, `@hearsay-tools/squawk/cockpit-kit` (browser import map + shared Node/jsdom runtime module), `@hearsay-tools/squawk/plugin/test`, `@hearsay-tools/squawk/cockpit-kit/test` (code-split with `cockpit-kit` so external screen tests share one `ProjectScopeContext` and transport interceptor), and core pure contract constants (`@hearsay-tools/squawk/plugin/contract/{zoned-time,project-limits,attention-constants}`).
  - **Explicitly unstable:** Feature-owned `@hearsay-tools/squawk/plugin/contract/*` schema modules (which leave core during step 6 per [ADR 0081](0081-expose-the-running-contract-through-mirrored-plugin-subpaths.md)) and the five runner-kit subpaths (`/runtime`, `/model-settings`, `/managed-cli`, `/pi-rpc`, `/acp`).

### 4. Project-scoped plugins, remote hosts, and hosted mode

- **Project-scoped plugins excluded:** Process-wide registries seal once at boot across all projects (`boot.ts`), and project trees are writable by untrusted clones and running agents. Project-scoped plugins require a separate isolation and repo-trust design and stay out of scope.
- **Remote hosts unchanged ([ADR 0077](0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md), [ADR 0083](0083-plugin-screen-components.md) §5, [ADR 0085](0085-component-places.md) §4):** Each remote host manages its own installed plugins over SSH/CLI. Data places flow through the host gateway as Zod-validated JSON; browser screens and components never load through the gateway (HTTP 404) and load only from the main server when registered on both servers.
- **Hosted mode unchanged ([ADR 0070](0070-load-host-folder-plugins-and-export-the-runner-kit.md) §1 & §5):** No cockpit UI and no HTTP route manages plugins, even with `hsq remote-settings enable`, and the home-recovery routes (`/api/v1/home/recovery/*`) refuse `plugins.json` on both local and hosted cockpits as they refuse grant and token files. `GET /api/v1/health` omits `path` and local filesystem source paths in hosted mode and sends only fixed `PLUGIN_FAILURE_TEXT` failure messages. (Amended 2026-12-25 by [ADR 0092](0092-install-plugins-from-the-cockpit.md): a cockpit with `settingsAdmin` manages plugins over HTTP. The recovery and redaction rules stay.)

### 5. Standalone Reports package and bundled defaults

- All 6 runners and 11 built-in features — including **Reports** — stay bundled in `@hearsay-tools/squawk` by default (`VISION.md` Principle 1, ADR 0065 rule 2). Webhooks is not bundled: it is an external plugin ([ADR 0088](0088-unbundle-webhooks.md)).
- Reports source moves to a standalone package (`plugins/reports/`) outside `packages/cezar/src/`, built solely against installed `@hearsay-tools/squawk` public entries (owning its own `contract.ts`, `constants.ts` and self-contained `@scope` CSS with zero reads of `packages/web/src/styles/index.css`) and tested with `@hearsay-tools/squawk/plugin/test` and `@hearsay-tools/squawk/cockpit-kit/test` (sharing one runtime chunk with `@hearsay-tools/squawk/cockpit-kit`). Standalone core `artifactIndex` / SQLite backfill tests live in `packages/cezar/src/runs/artifact-index-api.test.ts`.
- `packages/cezar` copies built `plugins/reports/dist/` into `dist/features/reports/` at build time (verified by `check:pack`), while `loadBundledFeatures(dir?: string)` forwards omitted `dir` as `undefined` so default source-mode `bundledFeatureFolders()` discovers `<repo>/plugins/` alongside `src/features/` under `npm run dev` (leaving explicit `bundledFeaturesDir` test overrides isolated). A feature id in both folders stops boot. A packaged E2E test installs and removes `plugins/reports/` on a host with bundled Reports omitted and proves saved reports stay intact on disk.

## Changes to ADR 0070 and ADR 0065

| Document & section | Previous rule | Change under ADR 0087 |
| --- | --- | --- |
| **ADR 0065 rule 3** | Plugin API and runner kit remain unstable until Squawk installs plugin packages from npm or git. | Stability promise activates under semver (0.x minor / 1.0+ major) for `/plugin`, `/plugin/feature`, `/cockpit-kit`, `/plugin/test`, `/cockpit-kit/test`, and core pure contract constants (`zoned-time`, `project-limits`, `attention-constants`). Feature `/plugin/contract/*` schemas and the 5 runner-kit subpaths stay explicitly unstable. |
| **ADR 0070 §1 & Decision intro** | Loads plugins only from `<config>/plugins/`; no trust gate. | Adds managed packages under `<data>/plugins/` gated by `<config>/plugins.json` trust records and SHA-256 tree digests checked before `import()`. Manual `<config>/plugins/` folders remain supported with ADR 0070 trust. Project-scoped plugins and cockpit/HTTP installs remain excluded. |
| **ADR 0070 §5** | `source` is `'bundled' \| 'host'`; `PLUGIN_FAILURE_TEXT` has 4 reasons (`missing-entry`, `no-setup`, `import`, `setup`). | Adds `source: 'installed'`, optional `version`, and failure reasons `'not-trusted'`, `'trust-mismatch'`, `'trust-corrupt'`, `'version-mismatch'`. Keeps hosted-mode path redaction and fixed safe health errors. |
| **ADR 0070 §7** | All plugin entries are unstable. | Replaced by the tiered stability table in §3 above. |
| **ADR 0070 Consequences (Deferred work)** | Deferred npm/git installs and install/remove commands alongside project-scoped plugins, cockpit management, and plugin workflows. | Prebuilt remote git, local folder, `.tgz`, and npm installs plus `hsq plugins install\|update\|remove` are delivered; project-scoped plugins, cockpit management, and plugin workflows remain deferred. |

## Consequences

- Authors can distribute plugins via a prebuilt git repository, tarball, local folder, or npm package without requiring an npm account or private registry.
- Every installed package passes version validation, credential-free source checks, staging without scripts, host-CLI operator confirmation (refused when `HSQ_TASK_ID` is nonblank), and boot-time SHA-256 tree digest verification before a single line of its code executes; direct home-file writes by another process of the same OS user remain outside this boundary.
- External plugins gain first-class server and browser test kits (`@hearsay-tools/squawk/plugin/test` and `@hearsay-tools/squawk/cockpit-kit/test`) proven by Reports building and testing outside `packages/cezar/src/`.
- Existing users upgrading Squawk keep zero-config defaults (Reports stays bundled) and existing `<config>/plugins/` manual plugins keep working without breaking changes.
- Because the stability boundary excludes feature-owned `/plugin/contract/*` schemas and runner-internal subpaths, step-6 cockpit migrations and runner cleanups stay unblocked.

## Considered Options

- **Require a trust record for manual `<config>/plugins/` folders too.** Rejected. Breaks existing host-folder operators and copy-out workflows on upgrade when ADR 0070 already defines host-folder filesystem trust.
- **Trust on install prompt only, with no boot-time trust record or digest.** Rejected. Cannot detect tampering or unaccepted packages dropped into `<data>/plugins/` at boot.
- **Run `npm install && npm run build` inside source-only git clones during install.** Rejected for v1. Forces the host to carry build toolchains and forces the user to trust untrusted build scripts before inspecting built output.
- **Use `peerDependencies` for Squawk version matching.** Rejected. npm v7+ auto-installs `peerDependencies`, pulling a second copy of `@hearsay-tools/squawk` into plugin `node_modules/` against ADR 0070's single-copy rule.
- **Unbundle Reports completely from `@hearsay-tools/squawk`.** Rejected. Reports needs zero configuration and zero extra dependencies (`VISION.md` Principle 1); keeping it bundled while building it from standalone `plugins/reports/` proves the full external lifecycle without removing a working default for upgrading users.
- **Stabilize all 106 current `package.json` exports at once.** Rejected. Would freeze 88 internal contract modules that [ADR 0081](0081-expose-the-running-contract-through-mirrored-plugin-subpaths.md) explicitly removes during step 6.
