# Task file store, and webhooks and reports as bundled feature plugins
Status: done

Epic hearsay-tools/squawk#4559. Step 5 (fourth epic) of
[the plugin core roadmap](2026-11-18-plugin-core-roadmap.md). Builds on
[ADR 0065](../../docs/adr/0065-define-the-core-by-a-layer-map.md),
[ADR 0068](../../docs/adr/0068-publish-a-run-lifecycle-and-reach-the-run-store-through-ports.md),
[ADR 0069](../../docs/adr/0069-adopt-register-then-seal-registries-for-extension-tables.md),
[ADR 0072](../../docs/adr/0072-add-a-launch-slot-and-load-bundled-feature-plugins.md) and
[ADR 0073](../../docs/adr/0073-add-server-slots-and-load-automations-as-a-bundled-feature.md).
Recorded in
[ADR 0075](../../docs/adr/0075-add-a-task-file-store-live-topics-and-bundled-reports-and-webhooks.md).
Baseline: `main` at `ddeb7c2af`. The owner approved this design on 2026-11-30 (task `00a92a1c`).
Paths are under `packages/cezar/` unless noted.

## Goal

Put one store for the files of a task in the core, and load webhooks and the reports index as
bundled feature plugins. After this epic:

- `src/task-files/` is a core store that holds the files of a task by kind. Published artifacts
  are its first kind. The store names no artifact rule, and a test adds a second kind with no
  edit in the store.
- `SquawkPluginApi` has one new registration, `registerLiveTopic`. The reports topic is its
  first user.
- `src/features/reports/` holds the reports index, its two routes and its live topic.
  `src/features/webhooks/` holds the delivery code, `hsq webhook`, the launch part and the seven
  webhook routes. Each registers only through `SquawkPluginApi`, and no non-test source file and
  no shared testkit outside the folder imports it (`cez/bundled-feature-import`, zero baseline).
- With both folders absent, tasks complete and the cockpit shows no Reports page, no webhook
  settings and no notify option. With both present, a default install keeps its routes, its
  responses, its launch prompt bytes, its webhook payloads and retries, and its saved webhooks.

## Out of scope

- User attachments on the task file store: the next step 5 epic (owner decision, 2026-11-30).
  [The fit table](#user-attachments-fit-table) records what that work needs.
- A plugin API method that registers a task file kind. No first-party feature brings a kind in
  this epic (roadmap rule 1).
- Moving a cockpit view into a plugin: step 6. The Reports page, the webhook settings and the
  notify option stay in the cockpit (owner decision, 2026-11-26).
- Any change to saved data: webhook settings in the project registry, the `notify` and `webhook`
  fields of a run, stored artifacts, stored attachments, the `artifacts` table in `runs.db`. No
  stored file moves.
- Moving the artifact and report Zod schemas out of `packages/contract/`: cockpit views read them
  until step 6.
- Preview, autosave and activity as bundled plugins: later step 5 epics. A workspace-scoped live
  topic arrives with its first user there.
- Removing the webhooks feature's imports of `src/task-cli/`. `task-cli` is not a bundled folder.
- A feature kit, a feature folder that loads unchanged from outside the product, and a stable
  plugin API (ADR 0070 section 7 stands).
- Workers (`feature:workers`).

## Done when

- **Outcome:** Every child issue is closed, this spec is `Status: done`, the plan file is
  deleted, an ADR records the live topic registration and the task file store decision, and the
  roadmap reports the Squeal selection counts before and after.
- **Proof:** `npm run lint` passes with `cez/bundled-feature-import` at zero baseline;
  `layers.json` holds `feature:reports` and `feature:webhooks` for the two folders and no
  `feature:artifacts`; `git grep -i artifact -- packages/cezar/src/task-files/store.ts` prints
  nothing; the fixture-kind test passes; `hsq plugins` lists `reports` and `webhooks` as `bundled`
  with what each adds; the absent-boot unit test and the absent-folder browser spec pass; in a live
  cockpit a task on a real runner CLI delivers a webhook to a local receiver and its report
  appears in Reports.
- **Failure:** A non-test source file or a shared testkit outside `src/features/reports/` or
  `src/features/webhooks/` that imports into it fails `cez/bundled-feature-import`. With
  `features/webhooks/` absent, `notify: true` on `POST /runs` and on `POST /runs/:id/notify`
  answers `400`, and `hsq webhook` fails with `unknown command: webhook`. A publish over a kind's
  limit is refused with that kind's own numbers.

## Decisions

The owner approved all of these on 2026-11-30. Decisions 2 and 9 were the owner's own choices.

### 1. One core store for the files of a task, with kinds (`src/task-files/`)

The store owns the mechanics that are the same for every file of a task. A kind brings its rules
as one definition object.

| Part | Owner | Content |
| --- | --- | --- |
| Mechanics | `task-files/store.ts` | The no-follow anchored directory walk, the publish lock and its reaper, stage and rename, bounded snapshot reads, the size and sha256 check, list, the three-state index reads, removal, and the project admission check before each write |
| Kind definition | `task-files/kind.ts` | `id`; `folderSuffix` (the folder is always `<data dir>/runs/<run id>-<folderSuffix>`); `limits` (`maxFileBytes`, `maxFiles`, `maxRunBytes`); `recordSchema` (what `metadata.json` holds); `buildRecord` (the record for a new file); an optional step that adds values computed on read |
| Kinds table | `task-files/kind.ts` | A keyed register, seal, read table through `core/registry.ts`, sealed in `boot.ts`. It serves the operations that cover every kind. Removal is the first: one cleanup removes the folder of each registered kind |
| First kind | `task-files/artifact-kind.ts` | `id: 'artifact'`, `folderSuffix: 'artifacts'`, limits 10 MiB per file, 64 files and 64 MiB per task, `publishedArtifactSchema` as the record, the HTML title computed on read |

Rules:

- **The store names no artifact rule.** Every limit, the record shape, the title and the folder
  suffix come from the kind. The word "artifact" does not occur in `task-files/store.ts`.
- **The store does not decide who may write.** A kind's module owns its write entry point and
  passes its own definition to the store. For the artifact kind that is `hsq artifact publish`,
  which the agent runs with the directory the kind's launch part hands out. A cold command
  therefore needs no sealed table.
- **A new kind needs no edit in the store or in its callers.** `task-files/fixture-kind.test.ts`
  registers a second kind with another suffix, other limits and another record, then publishes,
  lists, reads, hits its own limit and removes, through the unchanged store.
- **The store reads the folders that exist.** `runs/<run id>-artifacts/<id>/{content,metadata.json}`,
  the lock directory `.publish.lock` and the `.pending-*` staging names keep their format.
- **Public names stay.** `hsq artifact publish`, `ARTIFACTS_DIR`, the five
  `/runs/:id/artifacts...` routes, `/runs/:id/file-link`, the artifacts launch part (`artifacts`,
  order `30`) and its prompt bytes.
- **No plugin API method registers a kind.** The artifact kind is core and registers from the
  boot files. A method arrives with the first plugin that brings a kind.

Layers after S1:

| File | Layer | From |
| --- | --- | --- |
| `task-files/store.ts`, `kind.ts`, `artifact-kind.ts`, the launch and removal modules | `core` | `artifacts/store.ts`, `lifecycle.ts`, `removal-slot.ts` |
| `task-files/artifact-cli.ts` | `shell` (its own `layers.json` path) | `artifacts/cli.ts`. It imports `project-migration/recovery.ts`, a feature, so it cannot be `core` |
| `server/file-link.ts` | `shell` | `artifacts/resolve.ts`. It imports `server/git-changes.ts` |
| `artifacts/reports-index.ts`, `artifacts/reports-watch.ts` | `feature:artifacts` until S2 | unchanged in S1 |

`built-in-cli-commands.ts`, `built-in-launch-parts.ts` and `built-in-run-slots.ts` keep the
artifact rows. After S1 those rows import core and shell files, not a feature.

### 2. User attachments move in the next epic (owner decision)

This epic ships the store with one entry layout (a folder for each file with `content` and
`metadata.json`) and proves the kind seam with the fixture kind. S0 files a follow-up issue,
"user attachments as the second task file kind" (hearsay-tools/squawk#4572), for the next step 5
epic.

#### User attachments: fit table

| Fact | Published artifacts | User attachments | What the follow-up needs |
| --- | --- | --- | --- |
| Folder | `runs/<run id>-artifacts` | `runs/<run id>-images` | A kind with `folderSuffix: 'images'` |
| Entry layout | `<id>/content` and `metadata.json` | Flat files `<prefix>-<n>.<ext>`, no metadata | A second, flat layout in the store, because no stored file moves. This is the one store edit the follow-up makes |
| Writers | One: the CLI, under the publish lock | Two writers (`workflows/run/attachment-writer.ts`, `delegation/context.ts`) and one orphan deleter (`workflows/run/queued-input.ts`); no lock | One write entry point for each name family, or one for the folder |
| Run id | UUID only | Any safe file name | The run id rule becomes a kind rule |
| Limits | In the store today | In the contract (`attachmentInputSchema`, 4 per request) and `server/runs-routes.ts` (`MAX_QUEUED_ATTACHMENTS`, 8 queued) | The kind's `limits` |
| Removal | The removal cleanup | Inline in `runs/run-retention.ts`, one line before the cleanups, with `sourceDataDir` | The kinds table removes it; the order and the data directory choice need a case table |
| Readers of stored paths | `delegation/results.ts`, `project-migration/plan.ts` | `delegation/results.ts`, `delegation/context.ts`, `workflows/run/launch-read-resolver.ts`, three launch-read lint files | Saved absolute paths stay valid |

### 3. One new plugin registration: `registerLiveTopic` (`src/core/live-topic-registry.ts`)

```ts
api.registerLiveTopic({
  id: 'reports',                 // topic names are `reports:project:<project id>`
  scope: 'project',
  loopbackReadable: false,       // default false: trusted connections only
  publisher(project, context) {  // ServerProjectHandle, ServerPluginContext
    return topicPublisher;       // or undefined when the project cannot serve it
  },
});
```

- The topic name is `<id>:project:<project id>`. For `reports` that is today's name, byte for
  byte, and the frames do not change.
- `src/server/` applies each registration to each socket hub in `createApp`, as a topic family.
  It resolves the project through `resolveLiveProject`, the admission the reports topic uses
  today. A plugin gets no hub.
- Only `scope: 'project'` ships. Reports uses nothing else (roadmap rule 1).
- It is a new register, seal, read registry (`core/live-topic-registry.ts`), sealed in `boot.ts`
  and sealed empty in `core-registries.testkit.ts`. `PluginContributions` gains `liveTopics`, and
  `hsq plugins` prints `live topics`.
- An `id` that is not a lowercase slug, a duplicate `id`, and an `id` that equals a core topic
  prefix (`activity`, `health`, the home recovery topic) are refused when the plugin commits.
- A `publisher` that throws gives the subscriber the hub's unknown-topic answer, as a core topic
  family resolver that throws does today (`server/ws.ts`). The server logs one warning for each
  topic id. A wrong shape is refused when the plugin commits, so a defect in a bundled feature's
  registration still fails the boot.

### 4. Reports as `src/features/reports/`

| Contribution | Content |
| --- | --- |
| HTTP routes: `reports` (project bundle) | `GET /reports`, `GET /reports/state`, with the same answers (`409` on an unavailable store, `400` on a bad query) |
| Live topics: `reports` | The publisher of `server/reports-topic.ts`, with its 500 ms coalescing |
| Server hooks: `reports` | Starts the index at the moments of today: the boot project after the listener binds, a lazily opened project when its context is built. The boot project's index starts from `onServerStart`, so an app built with no listener starts no index, as today |
| Capabilities: `reports` | `true` when the plugin is loaded |

The index reads the artifact kind through the core store (`task-files/`) and reads the report
rows through `runs/report-rows.ts`, which stays core. The cockpit keeps typed routes through a
`ReportsAppType` in `packages/api-client`, composed into the client as `AutomationsAppType` is,
with a bidirectional compile-time parity test (ADR 0073 section 2).

### 5. Webhooks as `src/features/webhooks/`

| Contribution | Content |
| --- | --- |
| Commands: `webhook` | `hsq webhook list` and `send`, unchanged |
| Launch parts: `webhooks` (order `20`) | The "Project webhooks" prompt part, with the same bytes |
| HTTP routes: a project bundle | `GET /agent-webhooks`, `POST /agent-webhooks/:webhook` |
| HTTP routes: a workspace bundle | `POST /projects/:projectId/webhook/test`, `POST /projects/:projectId/webhooks`, `PATCH` and `DELETE /projects/:projectId/webhooks/:webhookId`, `POST /projects/:projectId/webhooks/:webhookId/test` |
| Server hooks: `webhooks` | Attaches the delivery code to each served project's run lifecycle |
| Capabilities: `webhooks` | `true` when the plugin is loaded |

What stays core: `src/workspace/webhooks.ts` (the saved settings in the project registry entry),
the `notify` and `webhook` fields of a run, the legacy `PATCH /projects/:projectId { webhook }`
body, and `POST /runs/:id/notify`.

Delivery does not change: the payloads, the three attempts, the 1 s and 4 s backoff, the 10 s
timeout, the Bearer token, the dry-run event, the `webhook.failed` and `webhook.report` events.
Headless `hsq run` sends no webhook today and sends none after the move.

### 6. `POST /runs/:id/notify` stays core; the feature listens

The route keeps what it does to the run: it stores `notify` and appends the `handoff` event.
It no longer calls webhook code. The feature sends `task.subscribed`, with the optional message,
when it sees a `handoff` event with `notify: true` on the run lifecycle (`run.event`).

With no webhooks plugin loaded, nothing can deliver. `POST /runs` and `POST /runs/:id/notify`
then refuse `notify: true` with `400` and the message "Webhooks are not available on this
cockpit". The check reads the `webhooks` capability and comes before the existing "no webhook"
check. `notify: false` still clears the field.

### 7. Three additions to the server hook

Each has a first-party user in this epic. All three extend `registerServerHook` (ADR 0073
section 3); none is a new registration.

| Addition | Slice | First user | Why |
| --- | --- | --- | --- |
| `ServerPluginContext.cockpitOrigin`, a promise of the cockpit origin that resolves when the listener binds. An app built with no listener resolves it at once with `''` | S2 | Reports (start the boot index after listen), then webhooks (the task URL in a payload) | Today `start-server.ts` calls `reportsIndex(store).start()` and `taskWebhooks.setOrigin(...)` on `listening`, and `createApp` alone uses the origin `''` |
| `onProjectStoreOpened(project)`: fires once for each served project, after its run store opens and before recovery. It gets `home`, `id`, `root`, `dataDir` and `store` | S3 | Webhooks | Today `serve-command.ts` and `prepareManager` attach webhooks before recovery. `onProjectContextBuilt` fires after it, so the transitions that recovery makes would send no webhook |
| `context.projects.resolveId(raw)` and `context.projects.registryEntry(raw)` | S3 | Webhooks (the five settings routes) | The routes take `/projects/:projectId`, with `default` and the boot project, for a project that may have no open context |

### 8. Absent means absent: no off switch

Neither feature gets an environment variable. A plugin is loaded or its folder is absent.
[The case table](#boot-route-and-capability-cases) pins both states. `GET /api/v1/health` gains
`capabilities.reports: true` and `capabilities.webhooks: true` on a default install. That is the
one intended change to a response; the contract already admits plugin capability flags.

The cockpit reads the two flags in `packages/web/src/lib/capabilities.ts` and hides, when a flag
is not `true`:

- Reports: the navigation item in the sidebar, the More sheet, the view tabs and the command
  palette. A direct `/reports` renders the cockpit Not Found view.
- Webhooks: the webhook section in project settings, the notify option on a new task and the
  handoff action on a task.

### 9. Delivery cadence and merge authority

S0 lands this spec, the plan and the child issues as a docs PR. S1 to S5 land one after the
other into `main`. S2 and S3 share `server/server.ts`, `server/start-server.ts`,
`server/project-context.ts`, `plugin/api.ts` and `core/server-hook-registry.ts`; S1 and S3 share
the `built-in-*.ts` files; parallel slices must own disjoint files (owner rule, 2026-11-19).

Merge authority, the owner's choice on 2026-11-30 (task `00a92a1c`): "Coordinator merges all.
After the land-pr gate passes (review clean, CI green), the coordinator merges every PR of this
epic, including the never-list paths (layers.json, check.mjs)."

### 10. Boundary tracking and retained dependencies

- The outside importers in [Evidence](#evidence) are this epic's list (roadmap rule 3). The
  layer baseline holds no entry for these features, so its count stays 70.
- `features/webhooks/` imports `src/task-cli/` for the task status projection, the CLI exit codes
  and the cockpit discovery. It is a documented feature dependency until `task-cli` moves.
- `project-migration/plan.ts` names the artifact `metadata.json` and its `sourcePath` field, and
  `journal.ts` names the `artifact-metadata` rewrite kind. Migration is temporary and keeps that
  knowledge.
- `.ai/skills/auto-merge/check.mjs` names `src/artifacts/lifecycle.ts` on its never-list (prompt
  text that ships). S1 moves that entry with the file.

## Evidence

Measured on `main` at `ddeb7c2af` (2026-11-30).

- Layer `feature:artifacts` (`artifacts/`), non-test files: `store.ts` 407 lines, `resolve.ts`
  117, `lifecycle.ts` 34, `removal-slot.ts` 8, `cli.ts` 49, `reports-index.ts` 244,
  `reports-watch.ts` 105.
- Layer `feature:webhooks` (`webhooks/`, `runs/webhook.ts`): `runs/webhook.ts` 490 lines,
  `webhooks/cli.ts` 151, `webhooks/prompt.ts` 29.
- `src/lint/layer-import.baseline.json`: 70 entries, none for artifacts, attachments or webhooks.
- Outside production importers of the store, the resolver, the lifecycle, the removal slot and
  the CLI (6): `built-in-cli-commands.ts`, `built-in-launch-parts.ts`, `built-in-run-slots.ts`,
  `delegation/results.ts`, `server/project-run-files.ts`, `server/runs-routes.ts`. One testkit:
  `project-migration/project-migration.testkit.ts`. Two cockpit fixture scripts name the built
  store or its folder: `packages/web/scripts/tab-fixture-server.mjs`,
  `packages/web/scripts/report-fixture-preload.mjs`.
- Outside production importers of the reports index (4): `server/project-context.ts`,
  `server/start-server.ts`, `server/reports-api.ts`, `server/reports-topic.ts`.
  `server/activity-routes.ts` calls `registerReportsTopic`. No testkit imports it.
- Outside production importers of webhooks (9): `built-in-cli-commands.ts`,
  `built-in-launch-parts.ts`, `serve-command.ts`, `server/server.ts`, `server/server-deps.ts`,
  `server/workspace-projects.ts`, `server/runs-routes.ts`, `server/project-settings-routes.ts`,
  `server/projects-routes.ts`. A tenth file uses the object with no import:
  `server/start-server.ts`. One shared testkit: `workflows/monitoring-turn-rows.testkit.ts`.
- Live topics today, all registered in `createApp`: `health`, the home recovery topic,
  `activity:workspace`, the families `activity:project:` and `reports:project:`.
- Launch parts and their orders: `automations` 10, `webhooks` 20, `artifacts` 30, `jobs` 40.
- Cockpit: the Reports item and route have no gate; no webhook surface reads a capability; 22
  non-test files under `packages/web/src` name webhooks (21 source files and
  `routes/new-task.testkit.tsx`).
- Baseline Squeal rule-5 selection counts (778 test files for `artifacts/store.ts`, 292 for
  `artifacts/reports-index.ts`, 282 for `runs/webhook.ts`): the full before-and-after table is in
  [Final Squeal rule-5 selection counts](#final-squeal-rule-5-selection-counts).

## Case tables

No run state, run exit trigger, hold or resume, cross-run relationship, `ToolGrant` mapping,
worktree write, detached process or rule text changes. The publish lock moves with the store and
keeps its format, so its table states the unchanged order.

### Boot, route and capability cases

| Case | Path or trigger | Behavior at shipped defaults |
| --- | --- | --- |
| Default install (both folders present) | `bootRuntime()` and `startServer()` | Both load with `source: 'bundled'`; `capabilities.reports` and `capabilities.webhooks` are `true`; every route answers as before; the reports topic serves `reports:project:<id>`; the launch prompt bytes are unchanged; `hsq plugins` lists each plugin with its contributions |
| `features/reports/` absent | `bootRuntime({ bundledFeaturesDir })` | Boot succeeds; `hsq plugins` omits `reports`; `capabilities.reports` is omitted; `/reports` and `/reports/state` answer `404`; a subscription to `reports:project:<id>` gets the hub's unknown-topic answer; artifacts still publish, list and open; the cockpit hides Reports and a direct `/reports` renders Not Found |
| `features/webhooks/` absent | `bootRuntime({ bundledFeaturesDir })` | Boot succeeds; `hsq plugins` omits `webhooks`; `capabilities.webhooks` is omitted; the seven routes answer `404`; `hsq webhook` fails with `unknown command: webhook`; the launch has no webhook prompt part; `notify: true` is refused with `400`; saved webhooks stay in the registry; the cockpit hides the webhook settings, the notify option and the handoff action |
| A run that has `notify: true`, webhooks absent | Any status change | No delivery and no error; the field stays; delivery resumes on a start with the plugin loaded |
| Recovery changes a run with `notify: true` | Server start, webhooks present | The webhook is sent: the feature attached in `onProjectStoreOpened`, before recovery |
| `POST /runs/:id/notify { notify: true, message }`, webhooks present | The core route | The field is stored, the `handoff` event is appended, and the feature sends one `task.subscribed` with the message |
| Headless `hsq run` | No server | No server hook fires; no webhook is sent, as today |
| Unsealed registry read | `registeredLiveTopics()`, the task file kinds table | Throws the unsealed error that names `boot.ts` (fail closed) |
| A fixture kind | `task-files/fixture-kind.test.ts` | Publishes into its own folder, is refused at its own limits, and the one removal cleanup removes its folder with the artifact folder |
| A live topic id that collides | A plugin registers `activity`, or an id twice | The plugin's commit is refused; the plugin is skipped and reported as other conflicts are |

### Lock and ownership cases

| Path | Locks or claims taken, in order | Owner check and result for a missing or unreadable record |
| --- | --- | --- |
| Publish a task file (any kind) | 1. The project admission check on the data directory (migration fence); 2. `.publish.lock/owner.json` in the kind's run folder, built as `.lock-candidate-<uuid>` and renamed into place, waited for 5 s; 3. stage in `.pending-<uuid>/` and rename to `<id>/` | Unchanged from `artifacts/store.ts`: a lock whose owner process on the same host is dead is reaped through the `.reaping` marker; an unreadable owner record is not stolen while fresh; a fenced project takes no write |
| Remove the files of a run | None; the removal cleanup runs inside history deletion | Unchanged: a redirected parent directory throws; a missing folder is not an error |

## Plan

Five child issues executed after S0 landed on `main` (the working `-plan.md` file was deleted in S5):

| Slice | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| S0 | hearsay-tools/squawk#4559 | This spec, the plan, the child issues, the follow-up issue for attachments, the Squeal baseline | — |
| S1 | hearsay-tools/squawk#4567 | The core task file store with kinds; the artifact kind; the fixture kind; the CLI, launch part, removal cleanup and file resolver leave the feature layer | S0 |
| S2 | hearsay-tools/squawk#4568 | `registerLiveTopic`; `cockpitOrigin`; reports to `features/reports/`; capability; `ReportsAppType` | S1 |
| S3 | hearsay-tools/squawk#4569 | `onProjectStoreOpened`; the registry lookups; webhooks to `features/webhooks/`; capability; `WebhooksAppType`; the `notify` refusal | S2 |
| S4 | hearsay-tools/squawk#4570 | The cockpit hides Reports and the webhook surfaces on the capabilities; the absent-folder browser spec | S3 |
| S5 | hearsay-tools/squawk#4571 | The absent-boot unit test; the live run; the ADR; the roadmap with the Squeal counts; this spec `done`; the plan deleted; the epic closed | S4 |

## Implementation record

Completed on 2026-11-30 across six slices:

- **S0 (spec, plan, child issues, and follow-up hearsay-tools/squawk#4572):** PR
  hearsay-tools/squawk#4573 (merged at `e41b8cb99`).
- **S1 (core task file store with kinds, closes hearsay-tools/squawk#4567):** PR
  hearsay-tools/squawk#4575 (merged at `56f3a1daa`).
- **S2 (`registerLiveTopic`, `cockpitOrigin`, bundled `reports`, closes hearsay-tools/squawk#4568):**
  PR hearsay-tools/squawk#4576 (merged at `a255764af`).
- **S3 (`onProjectStoreOpened`, project registry lookups, bundled `webhooks`, `notify` refusal,
  closes hearsay-tools/squawk#4569):** PR hearsay-tools/squawk#4577 (merged at `b546e98c4`).
- **S4 (cockpit capability gates and absent-folder browser spec, closes hearsay-tools/squawk#4570):**
  PR hearsay-tools/squawk#4578 (merged at `d331164ce`).
- **S5 (acceptance and records, closes hearsay-tools/squawk#4571):** adds
  `workflows/absent-reports-webhooks-features.test.ts`,
  [ADR 0075](../../docs/adr/0075-add-a-task-file-store-live-topics-and-bundled-reports-and-webhooks.md),
  the roadmap step 5 update and Squeal selection table, and the live run record below; sets this
  spec to `Status: done` and deletes the working plan file. Follow-up for user attachments:
  hearsay-tools/squawk#4572.

Note on `src/artifacts/`: `packages/cezar/src/artifacts/contract.test.ts` is the last file
remaining in `src/artifacts/`. It tests the artifact wire contract
(`@open-mercato/cezar-contract/artifacts`) and stays in place because
`packages/cezar/src/lint/test-unpinned-clock-date.baseline.json` pins its path (a shrink-only lint
baseline, so moving it is not a plain `git mv` with import-path edits).

### Final Squeal rule-5 selection counts

Measured on `main` at `d331164ce` (2026-11-30) with `squeal status <path> --json` (stdout only:
`.selection.testFiles | length` and `.selection.complete`), compared against the S0 baseline at
`ddeb7c2af`.

| Baseline path (`ddeb7c2af`) | Before (`ddeb7c2af`) | `complete` | Path on `main` (`d331164ce`) | After (`d331164ce`) | `complete` | Delta |
| --- | --- | --- | --- | --- | --- | --- |
| `packages/cezar/src/artifacts/store.ts` | 778 | `true` | `packages/cezar/src/task-files/store.ts` | 772 | `true` | −6 |
| `packages/cezar/src/artifacts/reports-index.ts` | 292 | `true` | `packages/cezar/src/features/reports/reports-index.ts` | 144 | `true` | −148 |
| `packages/cezar/src/runs/webhook.ts` | 282 | `true` | `packages/cezar/src/features/webhooks/webhook.ts` | 146 | `true` | −136 |
| `packages/cezar/src/webhooks/cli.ts` | 183 | `true` | `packages/cezar/src/features/webhooks/cli.ts` | 130 | `true` | −53 |
| `packages/cezar/src/server/server.ts` | 278 | `true` | same | 279 | `true` | +1 |
| `packages/cezar/src/server/project-context.ts` | 293 | `true` | same | 295 | `true` | +2 |
| `packages/cezar/src/server/start-server.ts` | 147 | `true` | same | 148 | `true` | +1 |
| `packages/cezar/src/core/server-hook-registry.ts` | 655 | `true` | same | 660 | `true` | +5 |
| `packages/cezar/src/features/automations/index.ts` (floor of a feature folder) | 149 | `true` | same | 153 | `true` | +4 |

### Sanitized live acceptance record (2026-11-30)

- **Setup:** `npm run build` and `npm run check:pack` at `d331164ce` (`check:pack ok`, bundled
  features `automations, github, hosts, jobs, mcp, reports, webhooks`). Started the built CLI on a
  loopback port (`--port 0 --no-open`) with both `HSQ_HOME` and `CEZ_HOME` set to `<scratch>/home`,
  a scratch git repository at `<scratch>/repo` with one commit, `HSQ_CLAUDE_PERMISSION_MODE=bypass`,
  `HSQ_REVIEW_GATE=0`, `HSQ_AUTONAME=0`, and CA variable names passed through
  `HSQ_ENV_PASSTHROUGH`. `GET /api/v1/projects` listed only the single scratch repository (`id:
  "repo"`, `status: "ok"`).
- **Plugins and health:** `hsq plugins` (built CLI, isolated scratch home) listed `reports`
  (`source: bundled`; `HTTP routes: reports`, `live topics: reports`, `server hooks: reports`,
  `capabilities: reports`) and `webhooks` (`source: bundled`; `commands: webhook`,
  `HTTP routes: agent-webhooks, project-webhooks`, `server hooks: webhooks`,
  `capabilities: webhooks`, `launch parts: webhooks`), with `Skipped (0)`. `GET /api/v1/health`
  reported `capabilities.reports: true`, `capabilities.webhooks: true`, and both plugins as
  `bundled`.
- **Webhook receiver and task run:** Started a loopback HTTP receiver logging method, path,
  `event`, task status, and body keys (no header values) to `<scratch>/receiver.jsonl`, and
  registered it on the scratch project (`tasks: true`, no token) via
  `POST`/`PATCH /api/v1/projects/repo/webhooks`. Started one `quick-task` run on `claude`
  (`haiku`) via `POST /api/v1/runs` with `notify: true`, instructing the agent to write
  `report.html` containing `<title>S5 Acceptance Report</title>`, publish it with `hsq artifact
  publish`, and call `cezar_done`. The run settled `done` (`error: null`).
- **Observed deliveries and report:** The local receiver recorded two `POST /hook` requests:
  `event: "task.subscribed"` (task status `queued`) and `event: "task.status"` (task status `done`),
  each with body keys `deliveryId, event, occurredAt, previousStatus, projectId, runId, seq, state,
  status, task, url, webhook`. `GET /api/v1/reports` returned `total: 1` with `name: "report.html"`,
  `title: "S5 Acceptance Report"`, `size: 112`, and `taskStatus: "done"`; `GET /api/v1/reports/state`
  reported `generation: 1`; `GET /api/v1/runs/<id>/artifacts` listed the published snapshot.
- **Cleanup:** Stopped the isolated cockpit and receiver via `hsq job stop` and deleted `<scratch>`.
