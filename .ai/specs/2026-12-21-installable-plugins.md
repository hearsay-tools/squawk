# Installable plugins and the trust decision
Status: done

Spec and plan for epic hearsay-tools/squawk#5661 ([roadmap step 4 follow-up](2026-11-18-plugin-core-roadmap.md#step-4-loader-and-package-format)), written under hearsay-tools/squawk#5662 and recorded in [ADR 0087](../../docs/adr/0087-installable-plugins.md). Amends [ADR 0070](../../docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md) and [ADR 0065](../../docs/adr/0065-define-the-core-by-a-layer-map.md) rule 3, and builds on [ADR 0077](../../docs/adr/0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md), [ADR 0080](../../docs/adr/0080-share-the-artifact-index-through-the-feature-kit.md), [ADR 0081](../../docs/adr/0081-expose-the-running-contract-through-mirrored-plugin-subpaths.md), [ADR 0083](../../docs/adr/0083-plugin-screen-components.md), and [ADR 0085](../../docs/adr/0085-component-places.md).

## Goal

Host operators can already copy a built plugin folder into `<config>/plugins/` and run it without a bundled copy ([ADR 0070](../../docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md), [ADR 0080](../../docs/adr/0080-share-the-artifact-index-through-the-feature-kit.md)), but Squawk has no install, update, or remove commands, no trust check before an installed package executes, no version-compatibility check, and no public test kits for plugins built outside this repository.

This epic adds:
- CLI commands (`hsq plugins install`, `update`, `remove`, and extended `hsq plugins`) for **prebuilt git**, **local folder**, **local `.tgz` tarball**, and **npm registry** plugin packages.
- An explicit **trust gate and SHA-256 tree digest check** so no code of an installed plugin package runs before the host operator accepts it.
- A **manifest and `engines.squawk` semver check** at install time and at every boot before `import()`.
- A **semver-stable public plugin surface**, including published server and browser test kits (`@hearsay-tools/squawk/plugin/test` and `@hearsay-tools/squawk/cockpit-kit/test`).
- Proof that **Reports** builds from its own standalone source tree outside `packages/cezar/src/`, passes both server and screen unit tests against the installed `@hearsay-tools/squawk` tarball, loads when installed, and leaves saved reports intact on disk when removed — while staying bundled in `@hearsay-tools/squawk` by default.

## Out of scope

- **Code changes in hearsay-tools/squawk#5662.** Delivered across child slices S1–S6 below.
- **Filing the child issues in hearsay-tools/squawk#5662.** The planning task files them after the owner approves this spec and draft ADR.
- **Project-scoped plugins (`.ai/squawk/plugins/` inside a repository).** Excluded with reasons in [Decision 5](#5-project-scoped-plugins-remote-hosts-and-hosted-mode).
- **Cockpit UI or HTTP routes that install, update, trust, or remove plugins.** Excluded on both local and hosted cockpits (`HSQ_REMOTE=1`), even when `hsq remote-settings enable` is active ([Decision 5](#5-project-scoped-plugins-remote-hosts-and-hosted-mode)).
- **Source-only git builds on install (`npm run build` inside an untrusted git clone).** Deferred; git installs accept prebuilt trees (plain JS or committed `dist/` on a branch or release tag) so zero untrusted scripts run before trust.
- **Unbundling Reports or any other built-in feature.** [ADR 0088](../../docs/adr/0088-unbundle-webhooks.md) decides about Webhooks later.
- **A plugin registry, marketplace, or automatic background plugin updates.**
- **Stabilizing feature-owned `/plugin/contract/*` schemas or the five runner-kit subpaths**, or moving GitHub, Preview, Activity, and Workers out of `packages/web/src` (later step-6 work; Four Stations Shell hearsay-tools/squawk#5567 owns `packages/web/src` shell, GitHub, and thread files).

## Done when

- **Outcome:** `hsq plugins install <source>` installs a plugin from a prebuilt git URL, local folder, local `.tgz`, or npm spec only after the operator accepts the trust warning (or passes `--yes`), `hsq plugins update` and `hsq plugins remove` manage installed packages cleanly, `hsq plugins` reports source, version, and trust state, and Squawk with no installed plugin starts with zero new prompts, files, or network calls.
- **Proof:** All child issues are closed, this spec is `Status: done`, and [ADR 0087](../../docs/adr/0087-installable-plugins.md) is accepted; automated tests prove zero plugin code runs before acceptance, prove a tampered or untrusted installed package is skipped before `import()`, prove a version-mismatched plugin is skipped with its name and both versions reported, and prove standalone `plugins/reports/` builds outside `packages/cezar/src/`, passes its server and screen unit tests against the installed `@hearsay-tools/squawk` tarball, loads when installed on a host without bundled Reports, and removes cleanly while leaving saved reports on disk.
- **Failure:** Any installed package lacking a valid trust record, failing SHA-256 tree digest verification, declaring an incompatible or missing `engines.squawk` range, bundling a copy of `@hearsay-tools/squawk`, or containing a symlink or another non-regular file fails closed before `import()`.

## Evidence

Measured on `origin/main` at `7cfd61287` (child of `8a922921c`; commit `7cfd61287` consolidated plugin staging in `plugin/api.ts` and exhaustive CLI labels in `plugin/cli.ts`).

### Correction to epic hearsay-tools/squawk#5661 Context

The Context of hearsay-tools/squawk#5661 states that *"No feature has run from outside this repository yet"*. That statement is inaccurate:
- `packages/cezar/test/e2e/feature-copy-out.test.ts:125-146` already moves `dist/features/reports` out of an installed tarball, copies it into `<config>/plugins/reports` with no `node_modules` ancestor, and proves `hsq plugins --json` reports `reports` as `source: "host"` and serves `/api/v1/p/default/reports` and navigation identically to bundled Reports (shipped in hearsay-tools/squawk#5342, [.ai/specs/2026-12-14-feature-kit.md](2026-12-14-feature-kit.md#evidence)).
- `packages/web/e2e/reports-host-plugin.e2e.ts` already boots the built CLI with an empty `bundledFeaturesDir`, loads copied `dist/features/reports` from `<config>/plugins/reports`, and proves both the Reports cockpit screen and the per-task report tab in Chromium.

What **remains unproven** today, and is the actual scope of epic hearsay-tools/squawk#5661:
1. A plugin with its own source tree and standalone build outside `packages/cezar/src/`.
2. `install`, `update`, and `remove` CLI commands with source and version reporting in `hsq plugins`.
3. The trust decision and boot-time verification before an installed plugin's code first runs.
4. Version-compatibility enforcement (`engines.squawk`) before load.
5. Feature unit tests (both server and browser screen) running against the installed `@hearsay-tools/squawk` package with zero private repository imports.

### Current plugin loader, exports, and Reports inventory (`7cfd61287`)

- **Loader and CLI:** `packages/cezar/src/plugin/loader.ts` loads bundled runners, bundled features, and `<config>/plugins/` folders in ASCII code-point order, exposing `source: 'bundled' | 'host'` and failure reasons `'missing-entry' | 'no-setup' | 'import' | 'setup'`. `SquawkPluginApi` (`packages/cezar/src/plugin/api.ts`) exposes **33** registration methods, all staged transactionally in `runPluginSetup`. `packages/cezar/src/plugin/cli.ts` implements `hsq plugins [--json]` only (running under `runtimeMode: 'always'`).
- **Home roots (`packages/cezar/src/home/home.ts`, `docs/migration.md`):** `<config>` holds user configuration, grants, and manual host plugins (`home.plugins = join(config, 'plugins')`) and is included in `hsq backup`; `<data>` holds managed binaries and versions (`home.versions`, `home.bin`) and is excluded from backup archives.
- **Public package exports (`packages/cezar/package.json`):** **106** export entries:
  - Package and runtime entries (12): `.`, `./app-type`, `./package.json`, `./cockpit-kit` (types only: `./dist/cockpit-kit.d.ts`, 48 runtime exports in `packages/web/src/plugin-kit/index.ts`), `./plugin`, `./plugin/feature`, `./plugin/runtime`, `./plugin/model-settings`, `./plugin/managed-cli`, `./plugin/pi-rpc`, `./plugin/acp`, and `./plugin/contract`.
  - Contract subpaths (94): **6** pure browser-safe modules in `dist/contract/pure/` (`attention-constants`, `project-limits`, `automation-constants`, `automation-schedule-math`, `reports-constants`, `zoned-time`) and **88** Zod schema modules backed by `dist/contract/index.js`.
  - **Missing test entries:** `@hearsay-tools/squawk/cockpit-kit/test` exists only as a workspace path alias (`packages/cezar/tsconfig.screens.json` → `packages/web/src/plugin-kit/test.tsx`) and is **not** exported in `packages/cezar/package.json`. No server-side plugin test kit (`./plugin/test`) exists.
- **Feature-folder escape baselines (`packages/cezar/src/lint/feature-folder-escape/`):** `reports.baseline.json` has **0** entries. The other 11 features sum **396** entries (`activity` 18, `automations` 50, `conversations` 72, `github` 40, `hosts` 47, `jobs` 11, `mcp` 18, `preview` 44, `pull-requests` 40, `webhooks` 24, `workers` 32).
- **Reports production files (`packages/cezar/src/features/reports/`, 10 production files + 2 screen tests):**
  - Server (8 `.ts` files: `capability.ts`, `contract.ts`, `index.ts`, `live-topic.ts`, `reports-index.ts`, `reports-watch.ts`, `routes.ts`, `server-hook.ts`): imports only `node:fs`, `node:url`, `node:crypto`, `@hearsay-tools/squawk/plugin` (`z` + types `SquawkPluginApi`, `CapabilityDefinition`, `LiveTopicDefinition`, `LiveTopicPublisher`, `CockpitTaskTab`, `HttpBundleRouteDefinition`, `ServerHookDefinition`), and `@hearsay-tools/squawk/plugin/feature` (`artifactIndex`, `matchesRunSearch`, `RUN_SEARCH_FIELDS`, `createProjectRoutes`, `queryZodValidator` + types `RunSummary`, `IndexedArtifact`, `ArtifactVersionGroup`, `ArtifactCursor`, `RunSearchField`). Zero imports from `@hearsay-tools/squawk/plugin/contract/*`.
  - Screen (2 `.tsx` files: `screen-src/index.tsx`, `screen-src/reports-screen.tsx`): imports `@hearsay-tools/squawk/cockpit-kit` (`Button`, `Link`, `ListDetailScreen`, `pluginApiRequest`, `productCommand`, `type ListDetailItem`), `type { Report, ReportsResponse }` from `@hearsay-tools/squawk/plugin/contract/reports`, and `REPORTS_QUERY_MAX` (`1000`) from `@hearsay-tools/squawk/plugin/contract/reports-constants`.
  - Screen build (`packages/cezar/scripts/build-plugin-screens.mjs`): bundles `screen-src/index.tsx` via `esbuild` (externalizing the 4 import-map specifiers) and compiles Tailwind v4 utilities using `packages/web/src/styles/index.css` (a private repo file) wrapped in `@scope ([data-slot="plugin-screen-host"], [data-slot="plugin-component-host"]){...}`. In `reports-screen.tsx`, only one `<code>` element in `emptyState` uses Tailwind utility classes (`rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground`).
- **Reports test imports outside public entries:**
  - Server tests (`packages/cezar/src/server/reports-api.test.ts` 681 lines, `reports-server-hook.test.ts` 239 lines, `reports-watch.test.ts` 248 lines, `reports-watch-unit.test.ts` 38 lines, `contract-parity.reports.test.ts`): import private core modules (`RunStore`, `RunDatabase`, `encodeRunRow`, `artifactIndex`, `ARTIFACTS_BACKFILL_KEY`, `publishRunWrite`, `snapshotRun`, `RunStoreOpenError`, `spawnCapacityRefusal`, `publishArtifact`, `readArtifact`, `Home`, `projectPaths`, `registerProject`, `createApp`, `startServer`, `ProjectContexts`, `WS_PATH`, `registerHttpRoute`, `sealHttpRoutes`, internal testkits) and `@open-mercato/cezar-contract/*`. Roughly half of `reports-api.test.ts` exercises core `artifactIndex` / SQLite backfill internals rather than Reports plugin logic.
  - Screen unit tests (`features/reports/screen-src/reports-screen.test.tsx` 268 lines, `reports-restore.test.tsx` 116 lines): import only `vitest`, `@testing-library/react`, `react-router`, `@hearsay-tools/squawk/cockpit-kit`, `@hearsay-tools/squawk/cockpit-kit/test`, and `REPORTS_QUERY_MAX`.
- **Layers (`packages/cezar/src/lint/layers.json`):** `"plugin/"` is already a directory prefix in `layers.json`, so new modules under `packages/cezar/src/plugin/` need no layer-map edits.
- **Health and remote gateway:** `GET /api/v1/health` (`packages/contract/src/health.ts`) returns `plugins: { loaded, failed }` with `source: 'bundled' | 'host'` and omits `path` when hosted (`!caps.localHandoff`). `packages/cezar/src/features/hosts/gateway.ts` (`isCockpitAssetPath`) refuses `/api/v1/cockpit/{screens,components}/...` with HTTP 404 before connecting to a remote host.

## Decisions

### Owner-approved product decisions (2026-12-21)

| # | Decision | Owner choice |
| --- | --- | --- |
| 1 | Trust gate before plugin code runs | **Trust record + SHA-256 tree digest for installed packages; manual `<config>/plugins/` folders unchanged.** Install stages with `--ignore-scripts`, shows a host-trust warning and package metadata, and records the digest in `<config>/plugins.json` only after confirmation (`--yes` for scripts). Boot verifies the trust record and digest before `import()`. Manual host folders keep ADR 0070 trust. |
| 2 | Package source forms | **Prebuilt git, local folder, local `.tgz` tarball, and npm registry spec.** Authors never need npm: a prebuilt git repo (plain JS or committed `dist/` on a branch or tag), local folder, `.tgz`, or npm package all work. Zero scripts run before trust; git installs pin the resolved commit SHA. |
| 3 | Stable API surface and version check | **Stabilize core plugin, feature, cockpit-kit, test kits, and core pure constants; enforce `engines.squawk`.** Stabilize under semver (0.x minor / 1.0+ major): `@hearsay-tools/squawk/plugin`, `/plugin/feature`, `/cockpit-kit`, `/plugin/test`, `/cockpit-kit/test`, and core pure contract constants (`zoned-time`, `project-limits`, `attention-constants`). Keep feature `/plugin/contract/*` schemas (ADR 0081) and the 5 runner subpaths unstable. Check `engines.squawk` at install and boot before `import()` (never `peerDependencies`). |
| 4 | Reports packaging and scope exclusions | **Standalone `plugins/reports/` package, still bundled by default; keep all exclusions.** Move Reports to a standalone package built only against installed `@hearsay-tools/squawk` and tested with `/plugin/test` and `/cockpit-kit/test`; copy its built output into `dist/features/reports/` during `packages/cezar` build so zero-config defaults keep Reports. Exclude project-scoped plugins, cockpit/HTTP installs, and remote-host browser code. |

### Trust decision options considered (Acceptance Criterion 2)

| Option | Behavior | Trade-off | Verdict |
| --- | --- | --- | --- |
| **A. Trust record + digest for installed packages; manual folders unchanged** | `hsq plugins install` stages with `--ignore-scripts`, displays host-trust warning + metadata, and writes a trust record (`<config>/plugins.json`) with SHA-256 tree digest only on confirmation (`--yes` for non-interactive scripts). Boot verifies the record and digest before `import()`. Manual `<config>/plugins/` folders keep ADR 0070 filesystem trust. | Enforces an auditable, tamper-evident boot gate for every installed package without breaking existing host-folder operators or copy-out workflows. | **Recommended · Chosen by owner (2026-12-21)** |
| **B. Trust record required for all non-bundled plugins** | Same install flow, plus manual `<config>/plugins/` folders stay skipped until `hsq plugins trust <name>` records their digest. | One uniform boot gate for all non-bundled code, but breaks existing drop-in host folders on upgrade until every operator manually trusts them. | Rejected |
| **C. Install prompt only (no boot-time trust record)** | `install` stages with `--ignore-scripts`, prompts once, and copies into `<config>/plugins/`. Boot loads every folder as in ADR 0070 with no trust record or digest check. | Simplest implementation, but cannot prove at boot that a package was accepted or unmodified after install. | Rejected |

### Detailed design

#### 1. Package manifest, source forms, and install layout

##### Package manifest (`package.json`)

Every installable plugin package is a directory or tarball containing a `package.json`:

```json
{
  "name": "@hearsay-tools/squawk-plugin-reports",
  "version": "0.19.0",
  "type": "module",
  "main": "./dist/index.js",
  "engines": {
    "squawk": "^0.19.0"
  }
}
```

Validation rules (applied at install, update, and boot):
- `name`: valid npm package name (`<= 214` chars). Default plugin `id` derives from the unscoped package name (`@scope/squawk-plugin-reports` → `squawk-plugin-reports`, or `--name <id>` override validated against `[a-z][a-z0-9._-]{0,79}`).
- `version`: strict semver string (`MAJOR.MINOR.PATCH` with optional prerelease/build).
- `engines.squawk`: **required** non-empty semver range string. Reject non-strings (such as `true` or numbers), missing values, or unparseable ranges.
- `squawk.entry` (optional) or `exports["."]` (string or `{ import | default }`) or `main` or fallback `index.mjs` / `index.js`: resolves to a single relative file path inside the package root ending in `.mjs` or `.js`. Reject `.ts`, `.tsx`, absolute paths, `..` traversal, or symlinks.
- **Single-copy rule (ADR 0070):** Reject any package whose `dependencies`, `optionalDependencies`, or bundled `node_modules/` contains `@hearsay-tools/squawk` (or legacy `@wjarka/cezarion`). Authors put `@hearsay-tools/squawk` in `devDependencies` for build-time types; runtime imports resolve through `resolve-hook.ts` to the running Squawk copy.
- **Package tree hygiene:** Every file under the staged package directory must be a regular file or directory. Reject every symlink, FIFO, socket and device node, also under `node_modules/`.

##### Supported source forms

All four forms stage into an isolated directory with **zero plugin scripts executed before trust**. Git sources are remote only: `https`, `http`, `ssh`, `git://` or `git@host:`. Install a local repository as a folder. A local source starts with a path or `file:`: a bare `plugin-1.0.0.tgz` is refused with a message that shows `./plugin-1.0.0.tgz`, and `@scope/plugin.tgz` is an npm package name, as in npm (owner decision 2026-12-25). The npm form takes registry specs only: a package name with an optional version, range or tag.

| Source form | Syntax examples | How Squawk stages it | Recorded source fields |
| --- | --- | --- | --- |
| **Prebuilt git** | `git+https://host/org/repo.git#v1.0.0`, `https://host/org/repo#dist`, `git@host:org/repo.git#main`, `ssh://git@host/org/repo#ref` | `git init` with no template, `git fetch --depth 1 --no-recurse-submodules` of the ref (default `HEAD`), then a detached checkout of `FETCH_HEAD`. Every call sets `GIT_TERMINAL_PROMPT=0` and `core.hooksPath=/dev/null`, so no git hook runs. Only the fetch reads the user's git configuration. Removes `.git/` before digesting. | `kind: 'git'`, `url`, `ref` (requested branch/tag/HEAD), `commit` (resolved 40-hex SHA) |
| **Local folder** | `./my-plugin`, `../plugin`, `/path/to/plugin`, `file:./my-plugin` | Copies regular files into staging and refuses every symlink. Leaves out `.git/` and `node_modules/` at the package root; copies `node_modules/` when `package.json` declares runtime `dependencies`. | `kind: 'folder'`, `spec` (resolved canonical path) |
| **Local tarball** | `./plugin-1.0.0.tgz`, `/path/to/plugin.tar.gz`, `file:plugin-1.0.0.tgz` | Extracts tarball into staging in-process (refusing path traversal, every link and every other non-regular entry in the archive headers; no shell commands). Computes tarball SHA-512 integrity. | `kind: 'tarball'`, `spec` (resolved canonical path), `integrity` |
| **npm registry** | `my-squawk-plugin`, `@scope/plugin`, `@scope/plugin@1.2.3`, `@scope/plugin@^1.0.0` | Runs `npm pack <spec> --json --ignore-scripts --pack-destination <stage-pack>` with npm's `git` setting pointing at no program, then extracts the tarball with the same safe extractor. | `kind: 'npm'`, `spec` (requested spec), `resolvedName`, `integrity` |

Squawk never runs `npm install`. Runtime `dependencies` ship in the package's `node_modules/`. Squawk refuses a package that declares runtime `dependencies` and ships none or only some of them. A plugin with no runtime `dependencies` (like Reports and all 6 bundled runners) needs no `node_modules/`.

##### Install location and state files

Following `docs/migration.md` (`Home` roots):
- **Package files (not backed up):** `<data>/plugins/<id>/releases/<digest16>/` holds each immutable extracted plugin tree; `<data>/plugins/.stage-<uuid>/` holds in-flight staging; `<data>/plugins/.leases/<pid>-<uuid>.json` holds active process leases (`{ pid, startToken, pluginId, releaseDir }`, using `core/process-stat.ts` as in `managed-install/cli-storage.ts`); `<data>/plugins/.lock` (with `withHomeLock(home.data, ...)` during short lease/prune transactions) serializes mutating CLI commands and release pruning.
- **Manifest and trust registry (backed up by `hsq backup`):** `<config>/plugins.json`, added to `HOME_FILE_PATTERN` (`packages/contract/src/home-recovery.ts`), `BACKUP_FILES` (`packages/cezar/src/workspace/backups.ts`), and `home/migration-plan.ts`, and written atomically through `HomeStore.writeJson` (`<config>` lock + journaled temp-file rename; example installed with `--name reports`):
  ```json
  {
    "schemaVersion": 1,
    "plugins": {
      "reports": {
        "id": "reports",
        "packageName": "@hearsay-tools/squawk-plugin-reports",
        "version": "0.19.0",
        "entry": "dist/index.js",
        "squawkEngine": "^0.19.0",
        "source": { "kind": "git", "url": "https://example.invalid/org/reports", "ref": "v0.19.0", "commit": "<40-hex>" },
        "releaseDir": "releases/<digest16>",
        "digest": "sha256:<64-hex>",
        "installedAt": "2026-12-21T20:00:00.000Z",
        "trustedAt": "2026-12-21T20:00:00.000Z"
      }
    }
  }
  ```
- **Manual host-folder plugins:** Stay in `<config>/plugins/<name>/` unchanged (ADR 0070).
- **Name collision rule:** `hsq plugins install` refuses an `<id>` that collides with a bundled runner/feature id, an existing installed plugin id (directing the user to `hsq plugins update <id>`), or an existing manual folder in `<config>/plugins/<id>/`. At boot, load order is: (1) bundled runners, (2) bundled features, (3) managed installed plugins from `<config>/plugins.json` in ASCII code-point order of `id`, (4) manual `<config>/plugins/` folders in ASCII code-point order (skipping any folder whose name collides with an already-loaded bundled or installed plugin).
- **Zero-config startup invariant:** When `<config>/plugins.json` does not exist and `<config>/plugins/` is absent or empty, boot performs zero prompts, creates zero files or directories, and makes zero network calls.

#### 2. CLI commands (`hsq plugins`)

| Command | Boot mode | Behavior |
| --- | --- | --- |
| `hsq plugins [--json]` | `runtime` | Lists bundled, installed (showing `id`, `source.kind`, `version`, resolved ref/commit or package name, `trust` state, and contributions), manual `host` plugins, and skipped plugins with full errors. |
| `hsq plugins install <source> [--yes] [--name <id>] [--json]` | `cold` | Acquires install lock; stages source with `--ignore-scripts`; validates manifest, tree hygiene, and `engines.squawk`; computes SHA-256 tree digest; prints package metadata and the host-trust warning; requires interactive confirmation on a TTY or `--yes` (refuses non-TTY without `--yes`, exit 2); moves staged tree into `<data>/plugins/<id>/releases/<digest16>/`; commits `<config>/plugins.json`; prints next step (`restart hsq serve to load`). Never imports or executes the plugin. |
| `hsq plugins update [<id>] [--yes] [--json]` | `cold` | Re-fetches one installed plugin (or all installed plugins when `<id>` is omitted) from its stored `source`; checks `engines.squawk`; skips unchanged digests; shows `old version/commit/digest → new version/commit/digest` and asks confirmation (or `--yes`); activates new release dir and commits `<config>/plugins.json`, then prunes unreferenced release dirs that have no live process lease in `<data>/plugins/.leases/` (retaining any release still in use by a running `hsq serve` until it exits). On refusal, mismatch, or error, leaves the prior active release and trust record untouched. |
| `hsq plugins remove <id> [--json]` | `cold` | Refuses bundled plugins and manual `<config>/plugins/<id>/` folders with a clear message. Acquires install lock; removes `<id>` from `<config>/plugins.json` first (atomic commit), then prunes unreferenced release dirs under `<data>/plugins/<id>/` that hold no live process lease (retaining an in-use release until the running server exits, then removing `<data>/plugins/<id>/` once empty). Never deletes project data, `runs.db`, or saved artifacts/reports. |
| `hsq plugins --help` | `cold` | Prints usage for `hsq plugins` and its subcommands without loading plugins. |

Running `install`, `update`, and `remove` **cold** guarantees that a broken, version-mismatched, or untrusted installed plugin can always be updated or removed cleanly.

#### 3. The trust gate and SHA-256 tree digest

1. **Before trust (staging):** Zero code from the package runs. Neither `npm` lifecycle scripts, nor `git` hooks, nor Node `import()` run during fetch, extraction, manifest parsing, or digesting.
2. **Trust warning text:** Interactive install/update prints:
   - Plugin id, package name, version, source kind and locator (including resolved git commit SHA or tarball integrity), `engines.squawk`, resolved entry path, and SHA-256 tree digest.
   - Warning: *"This plugin will run inside Squawk's Node process with all of Squawk's file access and agent logins, and any cockpit UI it registers runs in the cockpit browser origin. Install only plugins you trust."*
3. **Deterministic tree digest (`sha256:<hex>`):** Walks every file under the release directory in locale-independent ASCII code-point order of normalized POSIX relative paths; hashes `F\0<relpath>\0<byteLength>\0<fileBytes>\0` for every regular file. A symlink refuses the package, so the digest covers regular files only and is the same on Linux, macOS and Windows.
4. **Boot-time verification (before `import()`):** For every entry in `<config>/plugins.json`, the loader performs these read-only checks, in this order, before calling `import()`:
   1. `plugins.json` parses cleanly against its strict Zod schema (a corrupt `plugins.json` fails closed: logs one stderr error, skips all managed installed plugins with `reason: 'trust-corrupt'`, and continues booting bundled and manual plugins).
   2. The entry has a valid `trustedAt` timestamp and `digest` (`not-trusted` otherwise).
   3. The recorded `engines.squawk` matches `readOwnVersion()` (`version-mismatch` otherwise, reporting plugin name, declared range, and running Squawk version).
   4. Re-computing the SHA-256 tree digest of `<data>/plugins/<id>/<releaseDir>` equals `entry.digest` (`trust-mismatch` otherwise).
   5. `engines.squawk` in the on-disk `package.json`, read after the digest check, matches too (`version-mismatch` otherwise), and the entry file exists (`missing-entry` otherwise).
   Only after these checks pass does the loader call `import(entry)` and `runPluginSetup`.
5. **Orphan directories under `<data>/plugins/`:** Any directory under `<data>/plugins/` that is not referenced by a trusted entry in `<config>/plugins.json` is never loaded.

#### 4. Stable public entries and version matching

##### Stability classification (amends ADR 0065 rule 3 and ADR 0070 §7)

Squawk follows semver (`0.x` minor bumps may contain breaking changes; `>=1.0.0` major bumps may contain breaking changes; patch releases never break stable entries).

| Entrypoint | Status | Notes |
| --- | --- | --- |
| `@hearsay-tools/squawk/plugin` | **Stable** | `SquawkPlugin`, `SquawkPluginApi`, `z`, core registration/lifecycle/forge/cockpit-place types. |
| `@hearsay-tools/squawk/plugin/feature` | **Stable** | `createProjectRoutes`, `createWorkspaceRoutes`, `createSessionRoutes`, route context types, `jsonZodValidator`, `paramZodValidator`, `queryZodValidator`, `artifactIndex`, `matchesRunSearch`, `RUN_SEARCH_FIELDS`, `RunSummary`, `IndexedArtifact`, `ArtifactVersionGroup`, `ArtifactCursor`, `componentAssets`. |
| `@hearsay-tools/squawk/cockpit-kit` | **Stable** | Browser UI kit types (`dist/cockpit-kit.d.ts`), shared Node/jsdom test runtime (`dist/cockpit-kit.js`), and the 4-name browser import map (`react`, `react/jsx-runtime`, `react-router`, `@hearsay-tools/squawk/cockpit-kit`). |
| `@hearsay-tools/squawk/plugin/test` | **Stable (new)** | Public server-side plugin test harness for external plugins. |
| `@hearsay-tools/squawk/cockpit-kit/test` | **Stable (promoted)** | Public browser screen/component test helper (`renderWithCockpitKit`, `seedCockpitTestState`, `SettingsDraftScope`, `cssRules`). |
| `@hearsay-tools/squawk/plugin/contract/{zoned-time,project-limits,attention-constants}` | **Stable** | Pure browser-safe core constants (`dist/contract/pure/`). |
| `@hearsay-tools/squawk/plugin/contract` & remaining `/plugin/contract/*` | **Unstable** | Feature-owned schemas leave core during step 6 ([ADR 0081](../../docs/adr/0081-expose-the-running-contract-through-mirrored-plugin-subpaths.md)). External plugins define their own wire schemas with `z` from `@hearsay-tools/squawk/plugin`. |
| `@hearsay-tools/squawk/plugin/{runtime,model-settings,managed-cli,pi-rpc,acp}` | **Unstable** | Runner-kit subpaths stay unstable while runner internals settle; runner plugins may still use them with an explicit `engines.squawk` range. |

##### Version-matching algorithm (`engines.squawk`)

- Pure zero-dependency semver parser and comparator in `packages/cezar/src/plugin/semver.ts` (no new runtime npm dependency, `VISION.md` Principle 1).
- Supports: exact (`0.19.0`), caret (`^0.19.0` → `>=0.19.0 <0.20.0`; `^1.2.3` → `>=1.2.3 <2.0.0`), tilde (`~0.19.0` → `>=0.19.0 <0.20.0`), explicit comparators (`>=`, `>`, `<=`, `<`, `=`), space-separated AND ranges, `||` OR unions, hyphen ranges (`0.19.0 - 0.20.0`), and prerelease tags (following standard npm semver: a prerelease Squawk version such as `0.19.0-nightly.1` satisfies a comparator only when a comparator in the same set names the same `major.minor.patch` tuple with a prerelease tag, OR when the user runs a matching prerelease range; nightly/dev testing documents `>=0.19.0-0 <0.20.0`).
- **Failure reporting:** When a plugin's `engines.squawk` does not match `readOwnVersion()`:
  - Install/update refuses and exits non-zero: `Plugin "<name>" requires Squawk <range>, but this host runs Squawk <current>.`
  - Boot skips the plugin before `import()` with `reason: 'version-mismatch'`, writes `[hsq] plugin "<name>" skipped: requires Squawk <range>, but this host runs Squawk <current>` to stderr, lists both versions in `hsq plugins`, and reports fixed safe text (`incompatible Squawk version; run \`hsq plugins\` on the host for details`) plus `version` on `GET /api/v1/health`.

#### 5. Project-scoped plugins, remote hosts, and hosted mode

| Surface | Rule | Reason |
| --- | --- | --- |
| **Project-scoped plugins** (`.ai/squawk/plugins/`) | **Excluded** | (1) Squawk's 20+ registries seal **once per process** at boot (`boot.ts`), while one server serves many projects; a project-scoped plugin cannot register process-wide routes, CLI commands, or runners without leaking across projects. (2) Git repositories can come from untrusted clones and agent tasks write inside worktrees, creating a separate repo-trust threat model. |
| **Remote hosts** (`/h/<hostId>/...`) | **Same rule as ADR 0077, ADR 0083 §5, ADR 0085 §4** | Each remote host manages and trusts its own installed plugins via SSH/CLI on that host. Data places (navigation, task lines, tabs, filters, row labels, badges, settings fields, `request` actions, `cockpit.note`) flow through the host gateway as Zod-validated JSON. Browser screens and components **never** load through the host gateway (`isCockpitAssetPath` returns HTTP 404); when both main and remote register the same screen/component, the cockpit loads the main server's module against the remote host's API. No gateway route installs, updates, trusts, or removes plugins on a remote host. |
| **Hosted mode** (`HSQ_REMOTE=1` or non-loopback bind) | **CLI-only; redacted health (ADR 0070 §1 & §5)** | No cockpit UI and no HTTP route installs, updates, trusts, or removes plugins, even when `hsq remote-settings enable` is granted. Only a host operator with shell access runs `hsq plugins ...`. On `GET /api/v1/health`, hosted mode omits `path` and omits local filesystem locators in `source` (sending only `name`, `source: 'bundled' | 'installed' | 'host'`, `version?`, and fixed `PLUGIN_FAILURE_TEXT` on failures). |

#### 6. Public test kits

1. **`@hearsay-tools/squawk/plugin/test` (server test harness, new):**
   - `createPluginTestHost(plugin, options?)` creates an isolated in-memory/temp-dir Squawk host for one plugin setup function (never touching real `<config>` or global sealed registries, or using an isolated test project store + Hono app):
     - `createProject()` / `seedRun(...)` / `publishArtifact(runId, { name, content, key? })` / `setRunStatus(runId, status)` / `updateRunTitle(runId, title)`
     - `request(path, init?)` to call registered project/workspace HTTP routes (returns `Response`)
     - `subscribeLiveTopic(topic)` to capture published live frames (`snapshot`, `content`, `metadata`)
     - `taskTabs(runId)`, `navigation()`, `capabilities()`, `screens()`, `components()`
     - `close()` to run server-hook shutdown and clean temporary directories
   - Resolves cleanly when imported from an external package that installed `@hearsay-tools/squawk` as a `devDependency` (no workspace aliases, no imports into `@open-mercato/cezar-contract` or `packages/cezar/src/`).
2. **`@hearsay-tools/squawk/cockpit-kit` runtime and `@hearsay-tools/squawk/cockpit-kit/test` (browser screen/component test harness, promoted):**
   - `packages/cezar/scripts/build-cockpit-kit-runtime.mjs` bundles `packages/web/src/plugin-kit/index.ts` and `packages/web/src/plugin-kit/test.tsx` together in **one code-split build** (`dist/cockpit-kit.js`, `dist/cockpit-kit-test.js`, and a shared internal chunk `dist/cockpit-kit-shared.js`), keeping `react`, `react-dom`, `react/jsx-runtime`, `react-router`, `@testing-library/react`, and `@tanstack/react-query` external. A plugin author installs them; Squawk declares no peer dependency, because npm then refuses to install Squawk in a project with another React version. Emits `dist/cockpit-kit-test.d.ts` beside `dist/cockpit-kit.d.ts`.
   - `packages/cezar/package.json` exports both `"./cockpit-kit": { "types": "./dist/cockpit-kit.d.ts", "default": "./dist/cockpit-kit.js" }` and `"./cockpit-kit/test": { "types": "./dist/cockpit-kit-test.d.ts", "default": "./dist/cockpit-kit-test.js" }`.
   - In the browser, the cockpit's `<script type="importmap">` continues mapping `@hearsay-tools/squawk/cockpit-kit` to Vite's single-React build unchanged. In external Vitest/jsdom unit tests, both the screen under test (`@hearsay-tools/squawk/cockpit-kit`) and the test harness (`@hearsay-tools/squawk/cockpit-kit/test`) resolve to the **same** shared runtime chunk, so `ProjectScopeContext`, query keys, and `addApiTransportInterceptor` (`onPluginApi`) share one module instance with zero context splitting.

#### 7. Reports as a standalone package, and what stays bundled

- **What stays bundled by default:** All 6 bundled runners (`claude`, `codex`, `opencode`, `pi`, `omp`, `antigravity`) and all 12 bundled features (including **Reports**) stay bundled inside `@hearsay-tools/squawk` (`dist/runners/` and `dist/features/`), preserving zero-config defaults (`VISION.md` Principle 1, ADR 0065 rule 2).
- **Standalone package location (`plugins/reports/`):**
  - Lives outside `packages/cezar/src/` and is **not** a workspace member that imports private `@open-mercato/*` packages.
  - Own `package.json`: `"name": "@hearsay-tools/squawk-plugin-reports"`, `"private": true`, `"version"`, the `@hearsay-tools/squawk` dev dependency and the `engines.squawk` range stamped by each Squawk release, `"main": "./dist/index.js"`, zero runtime `dependencies`, `devDependencies` containing `@hearsay-tools/squawk` (tarball/installed copy), `esbuild`, `typescript`, `react`, `react-dom`, `@types/react`, `@types/node`, `react-router`, `@tanstack/react-query`, `vitest`, `@testing-library/react`, `jsdom`.
  - Own `src/`: the server modules, `src/contract.ts` with the wire schemas and types, `src/constants.ts` with `REPORTS_QUERY_MAX = 1000`, and `src/screen/` (`index.tsx`, `reports-screen.tsx`, `style.css`). The screen imports the constant from `src/constants.ts`: `src/contract.ts` imports `z` from `@hearsay-tools/squawk/plugin`, which the browser import map does not have.
  - **Screen CSS without private `packages/web/` reads:** `src/screen/style.css` is a small `@scope ([data-slot="plugin-screen-host"])` stylesheet on cockpit CSS custom properties (`var(--muted)`, `var(--foreground)`, `var(--mono)`, `var(--radius)`). `build.mjs` writes `dist/index.js`, `dist/screen.mjs` and `dist/style.css` with `esbuild` only.
  - **Tests split cleanly:**
    - Standalone core tests for `artifactIndex`, SQLite backfill, and `RunStoreOpenError` are added in `packages/cezar/src/runs/artifact-index-api.test.ts` (S3), and S6 removes the superseded `packages/cezar/src/server/reports-{api,server-hook,watch,watch-unit}.test.ts` once `plugins/reports/test/` replaces their plugin-behavior coverage.
    - Reports plugin server tests live in `plugins/reports/test/*.test.ts` and import only published `@hearsay-tools/squawk` entries, with the host of `@hearsay-tools/squawk/plugin/test`. The tests import the plugin by its package name: in the repository an alias of `src/index.ts`, in a standalone copy the built `dist/index.js`.
    - Reports screen unit tests live in `plugins/reports/test/*.test.tsx` using only `@hearsay-tools/squawk/cockpit-kit/test` (sharing one runtime chunk with `@hearsay-tools/squawk/cockpit-kit`).
  - **Bundled release copy and source-mode discovery:**
    - In built packages (`dist/`), `packages/cezar/scripts/build-plugin-screens.mjs` calls `bundle-reports.mjs`, which runs `plugins/reports`' build and copies `plugins/reports/dist/` into `packages/cezar/dist/features/reports/` so `bundledFeaturesDir()` and `check:pack` keep identical defaults (S5 extends `check-pack.mjs` to include standalone bundled plugins under `<repo>/plugins/`).
    - In source checkouts (`npm run dev` / `tsx src/index.ts` / Vitest, where `import.meta.url.endsWith('.ts')`), S1 updates `loadBundledFeatures(dir?: string)` in `packages/cezar/src/plugin/loader.ts` so an omitted `dir` is forwarded as `undefined` to `bundledFeatureFolders(dir)` (passing `dir ?? bundledFeaturesDir()` to `loadBundledEntries`) rather than eagerly defaulting `dir` to `bundledFeaturesDir()`. S6 then extends `bundledFeatureFolders(dir?: string)` in `packages/cezar/src/plugin/bundled-features.ts` so `dir === undefined` scans both `packages/cezar/src/features/` and `<repo>/plugins/` (loading `plugins/<id>/src/index.ts`, with `plugins/reports/src/index.ts` resolving `./screen/index.tsx` in source mode and `./screen.mjs` in built `dist/` mode, preserving ASCII code-point order and failing closed on duplicate IDs). When a test passes an explicit `bundledFeaturesDir` override (such as an empty temp directory in absent-feature tests), `bundledFeatureFolders(dir)` scans only that directory. S6 adds regression tests covering both default `loadBundledFeatures()` source discovery and explicit empty-dir override isolation.
  - **Standalone E2E proof (`packages/cezar/test/e2e/plugin-install-reports.test.ts`):**
    1. Packs the `@hearsay-tools/squawk` tarball once and installs it in a consumer project and in a copy of `plugins/reports/`, both in a temp directory outside the repo.
    2. Builds the copy, runs its `typecheck` script, and runs its server and screen unit tests — asserting all pass.
    3. Removes bundled `dist/features/reports/` from the consumer's Squawk copy and installs the built Reports package. Without `--yes` and without a TTY the command exits 2, runs no plugin code (a marker file proves it) and writes no `plugins.json`. With `--yes` it installs, `hsq plugins --json` shows `reports` with `source: "installed"` and its version, and after a restart the Reports route and navigation item answer.
    4. Runs `hsq plugins remove reports`, restarts Squawk, and verifies `/api/v1/health` and navigation show no Reports item, the Reports API route returns 404, and the published report files are byte-identical on disk.
    5. `packages/web/e2e/reports-host-plugin.e2e.ts` opens the screen, the navigation item and the task tab of the installed package in the browser, and finds none of them after the remove.

## Plan

Slices with **disjoint file sets** (zero shared files between parallel slices, and zero overlap with Four Stations Shell hearsay-tools/squawk#5567 in `packages/web/src` shell, GitHub, and thread files):

| Slice | Parallel group | Owns (exact file set) | Scope & key proof |
| --- | --- | --- | --- |
| **S1: Manifest, semver, trust store & loader gates** | Wave 1 (parallel with S3, S4) | `packages/cezar/src/plugin/manifest.ts`, `packages/cezar/src/plugin/semver.ts`, `packages/cezar/src/plugin/trust-store.ts`, `packages/cezar/src/plugin/loader.ts`, `packages/cezar/src/home/home.ts`, `packages/cezar/src/home/migration-plan.ts`, `packages/cezar/src/workspace/backups.ts`, `packages/cezar/src/boot.ts`, `packages/contract/src/health.ts`, `packages/contract/src/home-recovery.ts`, plus unit tests (`plugin/{manifest,semver,trust-store,loader}.test.ts`, `home/boundary.test.ts`, `workspace/backups.test.ts`, `contract/src/home-recovery.test.ts`) | Adds `Home.installedPlugins` (`<data>/plugins`) and `Home.pluginsManifest` (`<config>/plugins.json`), adds `plugins.json` to `HOME_FILE_PATTERN` (`home-recovery.ts`), `BACKUP_FILES` (`workspace/backups.ts`), and `home/migration-plan.ts` (verifying `HomeStore.writeJson` and `hsq backup restore plugins.json`), adds zero-dep `engines.squawk` semver matcher, SHA-256 tree digester, process-lease acquisition/pruning helpers (`<data>/plugins/.leases/` via `core/process-stat.ts`), and boot-time trust + digest + version gates before `import()`. Updates `loadBundledFeatures(dir?: string)` in `loader.ts` to forward omitted `dir` as `undefined` to `bundledFeatureFolders(dir)` (passing `dir ?? bundledFeaturesDir()` to `loadBundledEntries`) so default boot preserves omitted-directory discovery for S6. Extends `PluginHealthEntry` with `'installed'`, `version?`, and fixed failure texts for `not-trusted`, `trust-mismatch`, `trust-corrupt`, `version-mismatch`. Proves zero code runs when untrusted/tampered/mismatched and zero prompts/files/network calls when no plugin is installed. |
| **S1b: Boot leases before the first import** (hearsay-tools/squawk#5680) | After S2 | `packages/cezar/src/plugin/loader.ts`, `packages/cezar/src/plugin/loader.test.ts` | Boot writes the process lease of every selected release in one data-lock section before the first gate or `import()`, so a concurrent `update` or `remove` cannot prune a release that waits for its turn. |
| **S2: Source fetchers & `hsq plugins` CLI** | Wave 2 (after S1) | `packages/cezar/src/plugin/sources.ts`, `packages/cezar/src/plugin/installer.ts`, `packages/cezar/src/plugin/cli.ts`, `packages/cezar/src/built-in-cli-commands.ts`, plus unit tests (`plugin/{sources,installer,cli}.test.ts`) | Implements safe staging for prebuilt git (shallow fetch, hooks disabled, commit SHA captured), local folder, local `.tgz` (in-process safe tar extraction), and npm (`npm pack --ignore-scripts`). Implements `hsq plugins install`, `update`, `remove` (cold dispatch), interactive host-trust warning + `--yes`, lock serialization, atomic activation/rollback, lease-aware deferred release pruning (proving `update`/`remove` while `hsq serve` runs keeps `/api/v1/cockpit/{screens,components}/...` readable before restart and cleans up after exit), and extended `hsq plugins` listing source, version, and trust state. |
| **S3: Public server test kit & core artifactIndex tests** | Wave 1 (parallel with S1, S4) | `packages/cezar/src/plugin/test-kit.ts`, `packages/cezar/src/plugin/test-kit.test.ts`, `packages/cezar/src/runs/artifact-index-api.test.ts` | Implements `createPluginTestHost` (`@hearsay-tools/squawk/plugin/test`) for external server plugin tests without private core imports, and adds standalone core `artifactIndex` / SQLite backfill / `RunStoreOpenError` tests in `runs/artifact-index-api.test.ts` (touching no `server/reports-*.test.ts` files). |
| **S3b: Test kit setup validation** (hearsay-tools/squawk#5673) | Wave 1 (after hearsay-tools/squawk#5667, S3) | `packages/cezar/src/core/registry.ts`, `packages/cezar/src/plugin/api.ts`, `packages/cezar/src/plugin/test-kit.ts`, `packages/cezar/src/core/http-route-registry.ts`, `packages/cezar/src/core/session-route-registry.ts`, `packages/cezar/src/workflows/run/wait-kind-registry.ts`, `packages/cezar/src/core/cockpit-places/hosted-assets.ts`, `packages/cezar/src/core/cockpit-places/navigation-and-actions.ts`, `packages/cezar/src/core/cockpit-places/settings.ts`, `packages/cezar/src/core/cockpit-places/task-list.ts`, `packages/cezar/src/core/registry.test.ts`, `packages/cezar/src/plugin/validate-setup.test.ts` | Adds `validatePluginSetup`, which runs every check of `runPluginSetup` detached from this process's registrations and commits nothing, and makes `createPluginTestHost` use it. Parity tests per check family prove that the kit refuses, with the same error, what the product refuses when nothing else is registered. |
| **S3c: Test kit link checker and lifecycle listeners** (hearsay-tools/squawk#5681) | After S3b | `packages/cezar/src/boot.ts`, `packages/cezar/src/built-in-registrations.ts`, `packages/cezar/src/core/{registry.ts,cockpit-places/hosted-assets.ts}`, `packages/cezar/src/plugin/{api,test-kit}.ts`, `packages/cezar/src/runs/{lifecycle-registry,store}.ts`, `packages/cezar/src/server/server.ts`, `packages/cezar/src/workflows/run/wait-kind-registry.ts`, `packages/cezar/src/lint/layers.json`, plus unit tests | The test kit checks cockpit links and calls run-lifecycle listeners like the product. |
| **S4: Published shared cockpit-kit & browser test runtime** | Wave 1 (parallel with S1, S3) | `packages/cezar/scripts/build-cockpit-kit-runtime.mjs`, `packages/cezar/scripts/build-cockpit-kit-types.mjs`, `packages/web/src/plugin-kit/test-public.d.ts`, `packages/cezar/src/plugin/cockpit-kit-test-build.test.ts` | Builds `packages/web/src/plugin-kit/index.ts` and `test.tsx` in one code-split bundle (`dist/cockpit-kit.js`, `dist/cockpit-kit-test.js`, shared `dist/cockpit-kit-shared.js`) plus `dist/cockpit-kit-test.d.ts` so external jsdom tests share one `ProjectScopeContext` and transport interceptor (touching only `packages/web/src/plugin-kit/`, zero shell overlap with hearsay-tools/squawk#5567). |
| **S5: Package exports, resolve-hook & pack checks** | Wave 2 (after S3b, S4) | `packages/cezar/package.json`, `packages/cezar/scripts/check-pack.mjs`, `packages/cezar/src/pack-check.ts`, `packages/cezar/tsconfig.package.json`, `packages/cezar/src/plugin/resolve-hook.ts`, `packages/cezar/scripts/inline-contract.mjs` | Single owner of `package.json` and pack verification: exports `./plugin/test`, `./cockpit-kit` (`types` + `default`), and `./cockpit-kit/test` (`types` + `default`), wires `postbuild` for `build-cockpit-kit-runtime.mjs`, extends `check-pack.mjs` to include standalone bundled plugins under `<repo>/plugins/` (plus their built screen assets) alongside `src/features/`, marks stable vs unstable entries in declarations/pack checks, and verifies `typecheck:package` and `check:pack`. |
| **S6: Standalone Reports package, external proof & docs** | Wave 3 (after S2, S5) | `plugins/reports/**`, `packages/cezar/src/plugin/bundled-features.ts`, `packages/cezar/src/plugin/bundled-features.test.ts`, `packages/cezar/scripts/build-plugin-screens.mjs`, `packages/cezar/scripts/bundle-reports.mjs`, `packages/cezar/src/release/manifests.ts`, the typecheck, test, lint, clone and release tools that read `plugins/`, `packages/cezar/test/e2e/plugin-install-reports.test.ts`, `packages/web/e2e/reports-host-plugin.e2e.ts`, removal of `packages/cezar/src/features/reports/` and `packages/cezar/src/server/reports-{api,server-hook,watch,watch-unit}.test.ts`, `docs/plugins.md`, `.ai/specs/2026-11-18-plugin-core-roadmap.md`, `.ai/specs/2026-12-21-installable-plugins.md` (`Status: done`), `docs/adr/0087-installable-plugins.md` (accepted) | Moves Reports to `plugins/reports/`, extends default source-mode `bundledFeatureFolders(dir?: string)` (when `dir === undefined`, forwarded by S1's `loadBundledFeatures`) to discover `<repo>/plugins/` alongside `src/features/` with regression tests for both default source boot and explicit empty-dir override isolation, copies `plugins/reports/dist/` into `dist/features/reports/`, removes old `features/reports/` and `server/reports-*.test.ts`, runs the full standalone build + server/screen unit tests + install/remove + saved-reports-intact E2E proof against the installed tarball, updates docs, and closes epic hearsay-tools/squawk#5661. |

## Case tables

### Crash consistency (managed plugin install, update, and remove)

| Transition | Persisted writes in order | Interruption boundary | State left on disk | Recovery trigger and step at restart or read | Recovered state |
| --- | --- | --- | --- | --- | --- |
| **Install** | 1. Stage under `<data>/plugins/.stage-<uuid>` → 2. Atomic rename to `<data>/plugins/<id>/releases/<digest16>` → 3. Atomic `HomeStore.writeJson(<config>/plugins.json)` | Between 1 and 2 | Orphan `.stage-<uuid>` dir; `plugins.json` unchanged | The next `install`, `update` or `remove` cleans `.stage-*`; boot deletes nothing and ignores `.stage-*` and unreferenced release dirs | Clean prior state; zero untrusted code loaded |
| **Install** | Same 1 → 2 → 3 | Between 2 and 3 | Orphan `releases/<digest16>` dir; `plugins.json` has no entry for `<id>` | Boot loads only entries in `plugins.json`; next install of `<id>` overwrites or prunes unreferenced release dirs under lock | Untrusted release never loads; reinstall succeeds cleanly |
| **Install** | Same 1 → 2 → 3 | Crash inside step 3 | `HomeStore` temp file + journal in `<config>` | Impossible partial JSON: `HomeStore.writeJson` uses atomic temp-file rename + journal recovery on next read/write | Either old or complete new `plugins.json` |
| **Update** | 1. Stage new release → 2. Atomic rename to `releases/<newDigest16>` → 3. Atomic `HomeStore.writeJson(<config>/plugins.json)` pointing to new release → 4. Lease-aware prune of unreferenced `releases/<oldDigest16>` | Between 1 and 2, or 2 and 3 | Old release still active in `plugins.json`; new release orphan on disk | Boot continues loading old trusted release; next mutating command prunes unleased unreferenced release dirs | Prior version keeps running cleanly |
| **Update** | Same 1 → 2 → 3 → 4 | Between 3 and 4 (or step 4 deferred by a live lease) | `plugins.json` points to new release; old release dir stays on disk while leased | Running server keeps serving old release assets (`cockpit-screen-serve.ts`); new boot loads new release; once the old server exits, the next `install`, `update` or `remove` reclaims the stale lease and prunes `releases/<oldDigest16>` | Zero broken screen/component reads before restart; repeated recovery is idempotent |
| **Remove** | 1. Atomic `HomeStore.writeJson(<config>/plugins.json)` deleting `<id>` → 2. Lease-aware prune of `<data>/plugins/<id>/` | Between 1 and 2 (or step 2 deferred by a live lease) | `plugins.json` has no `<id>`; `<data>/plugins/<id>/` stays on disk while leased | Running server keeps serving registered screen/component assets before restart; new boot ignores directories absent from `plugins.json`; once the old server exits, the next `install`, `update` or `remove` reclaims the stale lease and deletes `<data>/plugins/<id>/` | Plugin stops loading on next boot; live server does not break mid-session; saved reports stay untouched |
| **Corrupt `plugins.json`** | External truncation or invalid JSON | Any time | Unparseable or schema-invalid `<config>/plugins.json` | Boot fails closed: skips all managed plugins (`trust-corrupt`), logs one stderr error, continues booting bundled and manual plugins; operator restores via `hsq backup restore` | Zero untrusted code executes; cockpit stays reachable |

### Lock and ownership cases

| Path | Locks or claims taken, in order | Owner check and its result for a missing or unreadable record |
| --- | --- | --- |
| `hsq plugins install` / `update` / `remove` | 1. `<data>/plugins/.lock` (exclusive filesystem lock with stale-owner check) → 2. `HomeStore` `<config>` write lock during `plugins.json` commit → 3. `withHomeLock(home.data, ...)` during lease-checked pruning | Missing `plugins.json` defaults to empty `{ schemaVersion: 1, plugins: {} }`. Unreadable or invalid `plugins.json` refuses mutating commands with recovery guidance (`hsq backup restore`) instead of overwriting. Live leases in `<data>/plugins/.leases/` protect in-use releases from pruning. |
| `bootRuntime()` plugin load | One short `withHomeLock(home.data, ...)` section that prunes stale leases, reads `plugins.json` again and writes the process leases of every entry it names, before the first gate or `import()`; the first read takes no lock, and the section is skipped completely when that read finds `plugins.json` absent, corrupt or empty. | Missing `plugins.json` loads zero managed plugins with zero locks, warnings, or created files. Unreadable/invalid `plugins.json` fails closed (`trust-corrupt`), skipping all managed plugins without throwing. Boot prunes stale leases, whose PID/`startToken` is dead (`recordedProcessLive`), and no release or `.stage-*` folder. |
| Concurrent `install` / `update` / `remove` | Same order (`<data>/plugins/.lock` → `HomeStore` `<config>` lock → `home.data` lock) | Second command waits up to lock timeout or fails cleanly naming the lock; never interleaves staging with manifest writes. |
| `update` or `remove` while `hsq serve` runs | Server holds live lease under `<data>/plugins/.leases/` before loading release assets; `update`/`remove` commits `plugins.json` then prunes only unleased releases under `withHomeLock(home.data, ...)` | Requests to `/api/v1/cockpit/{screens,components}/:id/{entry.mjs,style.css}` on the running server keep returning HTTP 200 before restart; after the server exits, the next `install`, `update` or `remove` reclaims the stale lease and deletes the unreferenced release dir. |

### Trust, digest, and version verification cases

| Case | Trigger | Behavior at shipped defaults |
| --- | --- | --- |
| Non-TTY `hsq plugins install` without `--yes` | Script or CI calls install without TTY | Refuses before activating or writing `plugins.json` (exit 2); stages are cleaned; zero plugin code runs |
| User declines interactive trust prompt | Operator answers `no` / Ctrl-C | Cleans stage dir; writes nothing to `plugins.json`; zero plugin code runs |
| Installed package modified on disk after trust | Any file edited, added, or deleted under `<data>/plugins/<id>/<releaseDir>` | Boot recomputes SHA-256 tree digest, detects mismatch before `import()`, skips with `trust-mismatch`, logs stderr warning, reports fixed safe text on `/api/v1/health` |
| Untrusted directory dropped into `<data>/plugins/<id>` | Manual copy into `<data>/plugins/` without `plugins.json` entry | Boot ignores it completely; zero plugin code runs |
| Manual plugin dropped into `<config>/plugins/<name>` | Host operator copies folder into `<config>/plugins/` | Keeps ADR 0070 trust and loads normally unless name collides with a bundled or installed plugin |
| Missing, non-string, or invalid `engines.squawk` | `engines.squawk` absent, `true`, `1`, or malformed range | Rejected at install/update (exit 1) and skipped at boot before `import()` (`version-mismatch`) |
| Incompatible `engines.squawk` (e.g. plugin built for `^0.18.0` on `0.19.0`) | Install, update, or boot after Squawk upgrade | Refused at install/update; skipped at boot before `import()` naming plugin, declared range (`^0.18.0`), and host version (`0.19.0`) |
| Plugin package bundles `@hearsay-tools/squawk` or lists it in `dependencies` | Install or update | Refused during staging before trust prompt (ADR 0070 single-copy rule) |
| Any symlink, FIFO or device in a tarball, folder, git tree or npm package | Install or update | Refused during staging before trust prompt; stage dir deleted |
| Runtime `dependencies` with no `node_modules/`, or with only some of them in it | Install or update | Refused during staging before trust prompt, naming the missing packages |
| Local git repository, or an npm alias, URL or git spec | Install | Refused before anything is fetched |
| Plugin with `postinstall` script in `package.json` | Install or update from npm, `.tgz`, git, or folder | Script never runs (Squawk never runs `npm install`, `npm pack` runs with `--ignore-scripts`, git hooks are disabled); plugin code never executes before trust |

### Remote host and hosted mode cases

| Case | Trigger | Behavior at shipped defaults |
| --- | --- | --- |
| Hosted cockpit (`HSQ_REMOTE=1` or non-loopback bind) | `GET /api/v1/health` | Returns `plugins: { loaded, failed }` with `source: 'bundled' | 'installed' | 'host'` and `version?`, omitting `path` and local filesystem source paths; failed entries use fixed `PLUGIN_FAILURE_TEXT` only |
| Hosted cockpit with `hsq remote-settings enable` | Any HTTP request trying to install/remove plugins | No plugin-management HTTP route exists (HTTP 404); management remains host CLI only |
| Remote host (`/h/<hostId>/...`) has an installed plugin with a screen or component | Opening screen or component on remote host | Gateway returns HTTP 404 on `/api/v1/cockpit/{screens,components}/...`; cockpit loads UI only from main server when main also registers matching `(id, scope, route)` / `(id, place)`, else renders inline remote-only notice |
| Project repo contains `.ai/squawk/plugins/` | Opening project or starting server | Ignored completely; zero code loaded from project trees |

### Reports standalone and removal cases

| Case | Trigger | Behavior at shipped defaults |
| --- | --- | --- |
| Default Squawk install (no installed plugins) | `hsq serve` / `hsq plugins` | Starts with zero new prompts, files, or network calls; bundled Reports loads from `dist/features/reports/` as `source: 'bundled'` |
| Source checkout (`npm run dev` / `tsx src/index.ts`) | Default `bootRuntime()` → `loadBundledFeatures(undefined)` | `loadBundledFeatures` forwards `undefined` to `bundledFeatureFolders()`, which scans `src/features/` and `<repo>/plugins/`, loading `plugins/reports/src/index.ts` as `source: 'bundled'` |
| Source checkout with explicit `bundledFeaturesDir: empty` | Absent-feature tests (`absent-reports-and-webhooks.test.ts`) | `loadBundledFeatures(empty)` forwards the explicit `empty` path; `bundledFeatureFolders(empty)` scans only `empty` and loads zero bundled features |
| Standalone `plugins/reports/` unit tests | `vitest` run outside repo against installed `@hearsay-tools/squawk` tarball | Server tests pass via `@hearsay-tools/squawk/plugin/test`; screen tests pass via `@hearsay-tools/squawk/cockpit-kit` + `/cockpit-kit/test` sharing one runtime chunk; zero private repo imports |
| Host without bundled Reports installs `plugins/reports/` | `hsq plugins install <pkg> --name reports --yes` + restart | `hsq plugins --json` lists `reports` with `source: 'installed'` and version; Reports nav, screen, task tab, and live updates match bundled behavior |
| Host removes installed Reports package | `hsq plugins remove reports` + restart | Cockpit shows no Reports nav item, `/reports` renders Not found, `/api/v1/p/:id/reports` returns 404, and published report files under `.ai/squawk/runs/<id>-artifacts/` stay intact on disk |

### Amended rule text (ADR 0070 and ADR 0065)

| Existing rule | Document | Disposition |
| --- | --- | --- |
| "Squawk loads plugins from one host folder, `<config>/plugins/`" | ADR 0070 §1 & Decision intro | **Amended by ADR 0087:** Squawk also loads managed installed packages from `<data>/plugins/` gated by `<config>/plugins.json` trust records; manual `<config>/plugins/` folders stay supported unchanged. Project-scoped plugins and cockpit/HTTP installs remain excluded. |
| "The plugin API and runner kit are unstable ... stability promise of ADR 0065 rule 3 starts when Squawk installs plugin packages from npm or git" | ADR 0070 §7 & ADR 0065 rule 3 | **Activated & refined by ADR 0087:** Semver stability (0.x minor / 1.0+ major) now covers `@hearsay-tools/squawk/plugin`, `/plugin/feature`, `/cockpit-kit`, `/plugin/test`, `/cockpit-kit/test`, and core pure contract constants (`zoned-time`, `project-limits`, `attention-constants`). Feature `/plugin/contract/*` schemas (ADR 0081) and the five runner-kit subpaths remain explicitly unstable. |
| "`source` is `bundled` or `host`; `PLUGIN_FAILURE_TEXT` covers 4 failure reasons" | ADR 0070 §5 | **Extended by ADR 0087:** `source` adds `'installed'` (plus optional `version`); `PLUGIN_FAILURE_TEXT` adds `'not-trusted'`, `'trust-mismatch'`, `'trust-corrupt'`, and `'version-mismatch'`, keeping hosted-mode path redaction and fixed safe error text. |
| "Deferred work: installing from npm or git, install and remove commands" | ADR 0070 Consequences | **Delivered by ADR 0087:** Prebuilt git, local folder, `.tgz`, and npm installs plus `hsq plugins install|update|remove` are now specified; project-scoped plugins, cockpit plugin management, and workflows inside plugins remain deferred. |
