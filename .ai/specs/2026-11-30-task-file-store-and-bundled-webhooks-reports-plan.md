# Task file store, and bundled webhooks and reports — working plan
Status: active

Working slice plan for
[the task file store and bundled webhooks and reports spec](2026-11-30-task-file-store-and-bundled-webhooks-reports.md)
(epic hearsay-tools/squawk#4559). Delete this file when S5 merges and the epic closes.
Paths are under `packages/cezar/` unless noted.

## Execution order and shared files

S1, S2, S3, S4 and S5 run one after the other, each against the `main` that holds its
predecessor. No two slices run at the same time.

| Shared file | Owner, in order | Note |
| --- | --- | --- |
| `src/lint/layers.json` | S1 (`task-files/` core, `task-files/artifact-cli.ts` shell), S2 (`feature:reports` added, `feature:artifacts` removed), S3 (`feature:webhooks` path) | An owner path: these PRs do not merge automatically |
| `.ai/skills/auto-merge/check.mjs` | S1 (the `artifacts/lifecycle.ts` never-list entry follows the file) | An owner path |
| `src/built-in-cli-commands.ts`, `src/built-in-launch-parts.ts` | S1 (artifact rows import `task-files/`), S3 (webhook rows leave) | — |
| `src/built-in-run-slots.ts` | S1 | — |
| `src/plugin/api.ts`, `src/plugin/index.ts`, `src/plugin/cli.ts`, `src/boot.ts`, `src/core-registries.testkit.ts` | S1 (kinds table sealed), S2 (`registerLiveTopic`) | — |
| `src/core/server-hook-registry.ts`, `src/server/plugin-server-hooks.ts` | S2 (`cockpitOrigin`), S3 (`onProjectStoreOpened`, the registry lookups) | — |
| `src/server/server.ts`, `src/server/start-server.ts`, `src/server/project-context.ts` | S2 (reports), S3 (webhooks) | `server/server.ts` is 998 lines (2 lines below the 1,000-line limit in `lint/file-length.ts`) |
| `src/server/runs-routes.ts` | S1 (artifact routes read `task-files/`), S3 (`notify`) | — |
| `packages/web/src/api/client-core.ts` | S2 (`ReportsAppType`), S3 (`WebhooksAppType`) | — |
| `packages/web/src/lib/capabilities.ts` and the cockpit views | S4 | — |
| `.ai/specs/2026-11-18-plugin-core-roadmap.md`, `docs/adr/` | S5 | — |

## Structural checks

Run each on `main` at every phase exit and record its output. A gap that is not on the
known-gap list fails the exit.

| Epic criterion | Check | Known gaps until |
| --- | --- | --- |
| No source file and no shared testkit outside `features/reports/` or `features/webhooks/` imports it | `npm run lint` (`cez/bundled-feature-import`, zero baseline), and the outside-importers `git grep` command below prints only files inside the two feature folders | S2 for reports (the 4 importers in the spec's Evidence); S3 for webhooks (the 9 importers and the one testkit in the spec's Evidence) |
| One core store holds task files by kind, and it names no artifact rule | The store-naming `git grep` command below prints nothing; `task-files/fixture-kind.test.ts` passes (`squeal status --wait 60000 packages/cezar/src/task-files/fixture-kind.test.ts`) | S1 |
| The feature layer for artifacts is gone | `git grep -n "feature:artifacts" packages/cezar/src/lint/layers.json` prints nothing | S2 |
| `hsq plugins` lists webhooks and reports as bundled and names what each adds | `plugin/cli.test.ts` and the absent-boot test of S5 | S3 |
| Every child issue is closed | `gh issue view <n> --repo hearsay-tools/squawk --json state` for each child | S5 |
| A default install keeps its routes, responses, launch prompt and saved webhooks | The existing tests pass with their expected values unchanged: `server/artifacts-api.test.ts`, `server/reports-api.test.ts`, `server/task-webhook-api.test.ts`, `workflows/launch-system-prompt.test.ts`, `workflows/system-prompt.test.ts`, the contract tests. The one intended response change is the two new `capabilities` keys in `GET /api/v1/health` | — (holds at every exit) |

```sh
# Row 1: outside importers of reports and webhooks (prints only files inside the two feature folders)
git grep -lE "artifacts/reports-(index|watch)|runs/webhook|webhooks/(cli|prompt)" -- packages/cezar/src ':!*.test.ts' ':!*.json'

# Row 2: core task file store names no artifact rule (prints nothing)
git grep -i artifact -- packages/cezar/src/task-files/store.ts
```

## Squeal selection baseline

Measured on `main` at `ddeb7c2af` (2026-11-30) with `squeal status <path> --json`: the length of
`.selection.testFiles`, and `.selection.complete`. No answer had a `selection.reason`.

| File | Test files selected | `complete` |
| --- | --- | --- |
| `packages/cezar/src/artifacts/store.ts` | 778 | `true` |
| `packages/cezar/src/artifacts/reports-index.ts` | 292 | `true` |
| `packages/cezar/src/runs/webhook.ts` | 282 | `true` |
| `packages/cezar/src/webhooks/cli.ts` | 183 | `true` |
| `packages/cezar/src/server/server.ts` | 278 | `true` |
| `packages/cezar/src/server/project-context.ts` | 293 | `true` |
| `packages/cezar/src/server/start-server.ts` | 147 | `true` |
| `packages/cezar/src/core/server-hook-registry.ts` | 655 | `true` |
| `packages/cezar/src/features/automations/index.ts` (the floor of a feature folder) | 149 | `true` |

## Slice details

### S1 — Core task file store with kinds (hearsay-tools/squawk#4567)

- **Store (`src/task-files/store.ts`, core):** the generic mechanics of `artifacts/store.ts`,
  with the kind as a parameter: directory helpers, publish, read, read record, list, the two
  index reads, removal. Every limit, the record schema and the folder suffix come from the kind.
  The store keeps the on-disk format, the lock and the admission check. Move verbatim first, then
  take the kind as a parameter.
- **Kind (`src/task-files/kind.ts`, core):** the `TaskFileKind` definition and the kinds table
  through `core/registry.ts` (`createKeyedRegistry`), sealed in `boot.ts` and in
  `core-registries.testkit.ts`. No `SquawkPluginApi` method.
- **Artifact kind (`src/task-files/artifact-kind.ts`, core):** the definition (spec decision 1)
  and the artifact-named helpers that callers use (`artifactDirectory` and the typed reads), so
  `delegation/results.ts`, `server/runs-routes.ts`, `server/project-run-files.ts` and
  `artifacts/reports-index.ts` change their import path only. `delegation/results.ts` and
  `artifacts/reports-index.ts` stop joining `<run id>-artifacts` and `<id>/content` themselves
  and ask the store.
- **Launch and removal (core):** `provisionArtifactDirectory` and `artifactInstructions` move with
  their text byte for byte. One removal cleanup removes the folder of every registered kind.
- **CLI (`src/task-files/artifact-cli.ts`, shell) and file resolver (`src/server/file-link.ts`,
  shell):** moved; `layers.json` gets `task-files/` under `core` and the CLI file under `shell`.
- **Followers:** `.ai/skills/auto-merge/check.mjs` (never-list path),
  `packages/web/scripts/tab-fixture-server.mjs`, `packages/web/scripts/report-fixture-preload.mjs`,
  `project-migration/project-migration.testkit.ts`, the 16 outside test files, and every doc that
  names a moved path (`npm run prepr` reader sweep).
- **Fixture kind (`src/task-files/fixture-kind.test.ts`):** registers a second kind and proves
  the case table row.
- **Not in S1:** `artifacts/reports-index.ts` and `artifacts/reports-watch.ts` stay in place as
  `feature:artifacts`.
- **Verification:** `npm run typecheck`, `npm run lint`, the store tests moved with the code
  (`store`, `store-windows`, `cli`, `lifecycle`), `server/artifacts-api.test.ts`,
  `delegation/results.test.ts`, the project-migration tests, `workflows/launch-system-prompt.test.ts`,
  `runs/removal-slots-unsealed.test.ts`, `boot.test.ts`; `npm run build && npm run check:pack`.

### S2 — Live topic registration and reports (hearsay-tools/squawk#4568)

- **Registry (`src/core/live-topic-registry.ts`):** keyed by `id`; the shape and the refusals of
  spec decision 3.
- **API:** `registerLiveTopic` with its staging table and shape check; `PluginContributions.liveTopics`;
  the `live topics` label in `plugin/cli.ts`; type exports in `plugin/index.ts`; seals in
  `boot.ts` and `core-registries.testkit.ts`.
- **Server (`src/server/plugin-live-topics.ts`):** applies each registration to the hub in
  `createApp` as a topic family, with `resolveLiveProject` and one logged warning per topic id
  when a publisher throws.
- **`cockpitOrigin`:** on `ServerPluginContext` (spec decision 7). `start-server.ts` resolves it
  on `listening`; `createApp` alone resolves it with `''`.
- **Feature (`src/features/reports/`):** `index.ts` and leaf modules for the route bundle, the
  live topic, the server hook and the capability; `reports-index.ts` and `reports-watch.ts` move
  in. `server/reports-api.ts`, `server/reports-topic.ts` and the `registerReportsTopic` call in
  `server/activity-routes.ts` go. `server/project-context.ts` and `server/start-server.ts` lose
  the `reportsIndex` import.
- **Typed client:** `packages/api-client/src/reports-routes.ts` (`ReportsAppType`), composed in
  `packages/web/src/api/client-core.ts`; `src/server/contract-parity.reports.test.ts`.
- **Layers:** `feature:reports` for `features/reports/`; `feature:artifacts` removed.
- **Docs:** `docs/areas/realtime-events.md` (a plugin's live topic), `docs/areas/http-api.md` if it
  lists the reports routes.
- **Followers:** `run-search-readers.test.ts` pins the path `artifacts/reports-index.ts`.
- **Verification:** registry tests (seal, duplicate, shape, reserved id), `plugin/api.test.ts`,
  `plugin/cli.test.ts`, `boot.test.ts`, `server/reports-api.test.ts`, `server/reports-watch.test.ts`,
  the reports browser specs, `npm run typecheck`, `npm run lint`, `npm run build && npm run check:pack`
  (`dist/features/reports/index.js` ships).

### S3 — Webhooks (hearsay-tools/squawk#4569)

- **Server hook:** `onProjectStoreOpened` (spec decision 7), fired from `serve-command.ts` before
  `recoverServeProject`, from `prepareManager` in `server/workspace-projects.ts`, and from
  `createApp` for a boot project that no earlier call covered; once for each store.
  `context.projects.resolveId` and `registryEntry`.
- **Feature (`src/features/webhooks/`):** `runs/webhook.ts`, `webhooks/cli.ts` and
  `webhooks/prompt.ts` move in; `index.ts` and leaf modules register the command, the launch part
  (order `20`), the two route bundles, the server hook and the capability. The delivery code
  attaches in `onProjectStoreOpened` and waits for `cockpitOrigin` before it sends.
  `webhookCliCommand()` resolves the entry file from its new depth, so the prompt bytes stay.
- **Notify:** `POST /runs/:id/notify` and `notifyRefusal` in `server/start-run-options.ts` follow
  spec decision 6. The feature sends `task.subscribed` from the `handoff` event on `run.event`.
- **Shell cleanup:** `serve-command.ts`, `server/server.ts`, `server/server-deps.ts`,
  `server/workspace-projects.ts`, `server/start-server.ts`, `server/runs-routes.ts`,
  `server/project-settings-routes.ts`, `server/projects-routes.ts`, `built-in-cli-commands.ts`
  and `built-in-launch-parts.ts` lose every webhook import and the `taskWebhooks` and
  `taskWebhookFetch` dependencies. `workflows/monitoring-turn-rows.testkit.ts` stops importing
  the feature; a testkit inside the feature folder holds the fetch seam.
- **Typed client:** `packages/api-client/src/webhooks-routes.ts` (`WebhooksAppType`) for the seven
  routes; `src/server/contract-parity.webhooks.test.ts`.
- **Layers:** `feature:webhooks` becomes `features/webhooks/`.
- **Verification:** the webhook tests moved with the code, `server/task-webhook-api.test.ts`
  with unchanged payload expectations, a test that a recovery transition sends a webhook, a test
  that `notify: true` is refused when the capability is absent, `workflows/launch-system-prompt.test.ts`,
  `npm run typecheck`, `npm run lint`, `npm run build && npm run check:pack`
  (`dist/features/webhooks/index.js` ships).

### S4 — Cockpit hides the absent features (hearsay-tools/squawk#4570)

- **Readers (`packages/web/src/lib/capabilities.ts`):** one reader for `reports` and one for
  `webhooks`, with the states the automations reader has for loading and absent. No other file
  reads the two flags.
- **Reports:** `NavAvailability` gains `reports`; the sidebar, the More sheet, the view tabs, the
  command palette and the page title follow it; `routes/reports.tsx` renders `<NotFoundRoute />`
  when the plugin is absent and does not call the routes or subscribe to the topic.
- **Webhooks:** the webhook section in project settings, the notify option on a new task and the
  handoff action on a task (the run header and the quick list) hide when the plugin is absent.
- **Browser spec:** one spec boots with an empty features folder, as
  `packages/web/e2e/automations-absent.e2e.ts` does, and finds no Reports item or page, no webhook
  settings and no notify option. The default-install specs stay green.
- **Docs:** `docs/areas/web-ui.md` names the two readers.
- **Verification:** the web unit tests, the browser spec, screenshots of the sidebar, project
  settings and the new-task form in both states, `npm run typecheck`.

### S5 — Acceptance and records (hearsay-tools/squawk#4571)

- **Absent-boot unit test (`src/workflows/absent-reports-webhooks-features.test.ts`):** the two
  absent rows of the spec's case table, and a completed task that publishes an artifact.
- **Live run:** an isolated cockpit (its own home; set `HSQ_HOME` and `CEZ_HOME` to the same
  path), a scratch repository, a real runner CLI, a project webhook that points at a local
  receiver. One task with notify on publishes an HTML report: the receiver gets `task.subscribed`
  and a `task.status`, and the Reports page lists the report. The record goes in the spec's
  implementation record with no secret and no host path.
- **Records:** the next free ADR number records the live topic registration, the task file store
  and the server hook additions; the roadmap's step 5 text and table get the epic's result and
  the before and after Squeal counts; the spec becomes `Status: done` with an implementation
  record; this plan file is deleted and its links fixed; the attachments follow-up is linked.
- **Structural checks:** every row above passes with an empty gap list.
