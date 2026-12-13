# Add a task file store, live topics, and bundled reports and webhooks

Approved design: [task file store, and webhooks and reports as bundled feature plugins](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-30-task-file-store-and-bundled-webhooks-reports.md),
including the owner's decisions of 2026-11-30 (task `00a92a1c`). Epic
hearsay-tools/squawk#4559, fourth epic of step 5 of the
[plugin core roadmap](../../.ai/specs/2026-11-18-plugin-core-roadmap.md). Builds on
[ADR 0065](0065-define-the-core-by-a-layer-map.md),
[ADR 0068](0068-publish-a-run-lifecycle-and-reach-the-run-store-through-ports.md),
[ADR 0069](0069-adopt-register-then-seal-registries-for-extension-tables.md),
[ADR 0070](0070-load-host-folder-plugins-and-export-the-runner-kit.md),
[ADR 0072](0072-add-a-launch-slot-and-load-bundled-feature-plugins.md), and
[ADR 0073](0073-add-server-slots-and-load-automations-as-a-bundled-feature.md).

## Decision

Squawk puts one kind-parameterized store for the files of a task in the core, opens a
project-scoped live WebSocket topic registration on `SquawkPluginApi`, extends
`registerServerHook` with three members needed by first-party features, and loads `reports` and
`webhooks` as bundled feature plugins with zero outside non-test or shared-testkit imports. Paths
below are under `packages/cezar/` unless noted.

### 1. Core task file store with kinds (`src/task-files/`)

- `src/task-files/store.ts` (`core`) owns the storage mechanics shared by every file of a task:
  the no-follow anchored directory walk, the `.publish.lock` publish lock and dead-owner reaper,
  `.pending-<uuid>/` staging and atomic rename, bounded snapshot reads, size and sha256
  validation, listing, three-state index reads (`read` / `missing` / `indeterminate`), removal,
  and the project admission check before each write. It names no artifact rule.
- `src/task-files/kind.ts` (`core`) defines `TaskFileKind<TRecord>` (`id`, `folderSuffix`,
  `limits`, `recordSchema`, `buildRecord`, optional `metadataPrefixBytes` and `computeOnRead`)
  and the register-then-seal kinds table (`registerTaskFileKind`, `sealTaskFileKinds`,
  `registeredTaskFileKinds`, `taskFileKind`), sealed at runtime boot (`src/boot.ts` via
  `sealBuiltInRunSlots`) and empty-sealed in `src/core-registries.testkit.ts`. No
  `SquawkPluginApi` method registers a kind until a plugin brings one (roadmap rule 1).
- `src/task-files/artifact-kind.ts` (`core`) registers the first kind (`id: 'artifact'`,
  `folderSuffix: 'artifacts'`, limits 10 MiB per file, 64 files and 64 MiB per task,
  `publishedArtifactSchema`, HTML `<title>` computed on read) and keeps the existing on-disk
  layout (`runs/<run id>-artifacts/<id>/{content,metadata.json}`) and public artifact routes and
  launch text (`artifacts`, order `30`).
- `src/task-files/removal-slot.ts` (`core`) runs one `taskFilesRemovalCleanup` across every
  registered kind when a run's history is deleted. `src/task-files/artifact-cli.ts` (`shell`) and
  `src/server/file-link.ts` (`shell`) move out of `feature:artifacts`.
- `src/task-files/fixture-kind.test.ts` proves a second kind with a different folder suffix,
  limits, and record shape works end to end without editing the store.

### 2. Live WebSocket topic registration (`src/core/live-topic-registry.ts`)

- `SquawkPluginApi.registerLiveTopic(topic: LiveTopicDefinition)` opens the register-then-seal
  live topic registry (`src/core/live-topic-registry.ts`), sealed in `src/boot.ts` and
  empty-sealed in `src/core-registries.testkit.ts`.
- Each definition provides a lowercase slug `id` (at most 55 characters so
  `<id>:project:<projectId>` fits within the 128-character WebSocket topic limit),
  `scope: 'project'`, optional `loopbackReadable` (default `false`), and
  `publisher(project, context) => LiveTopicPublisher | undefined | Promise<...>`. Only
  `scope: 'project'` ships; workspace-scoped topics wait for a first user.
- Duplicate ids, invalid shapes, and reserved core topic prefixes (`activity`, `health`, `home`)
  are refused when the plugin commits.
- `src/server/plugin-live-topics.ts` (`mountPluginLiveTopics`) mounts each registered topic as a
  `<id>:project:` topic family on the `SocketHub` in `createApp`, resolving subscribers' projects
  through `resolveLiveProject`. Errors log one stderr warning per topic id: publisher creation
  failures answer the hub's unknown-topic error, snapshot failures drop the snapshot, and `start`
  or cleanup failures are contained without crashing the hub. Plugins never receive the socket
  hub.
- `@hearsay-tools/squawk/plugin` exports `LiveTopicDefinition`, `LiveTopicPublisher`, and
  `LiveTopicScope`. `PluginContributions` adds `liveTopics: string[]`, rendered as `live topics:`
  by `hsq plugins`.

### 3. Three additions to `registerServerHook` (`src/core/server-hook-registry.ts`)

Each addition extends `registerServerHook` (ADR 0073 section 3) for a concrete first-party user:

- `ServerPluginContext.cockpitOrigin: Promise<string>` resolves with the bound cockpit origin
  once `start-server.ts` listens, or immediately with `''` when `createApp` runs without a
  listener. Reports waits on it in `onServerStart` to start the boot project's index only when a
  listener binds; webhooks binds it in `onProjectContextBuilt` to populate task URLs in payloads.
- `ServerHookDefinition.onProjectStoreOpened(project: ServerProjectStoreHandle)` is a synchronous
  hook called at most once per `(store, hook)` pair via `notifyProjectStoreOpened`
  (`src/server/plugin-server-hooks.ts`) after a served project's run store opens and before
  recovery (`serve-command.ts`, `workspace-projects.ts` `prepareManager`, and `createApp` for a
  boot project not yet notified). Webhooks attaches `TaskWebhook` there so recovery transitions
  still deliver webhooks.
- `ServerPluginContext.projects.resolveId(raw)` and `ServerPluginContext.projects.registryEntry(raw)`
  let workspace-scoped route bundles resolve `default`, the boot project, and registered project
  slugs without opening a project context.

### 4. Bundled `reports` and `webhooks` features (`src/features/reports/`, `src/features/webhooks/`)

- `src/features/reports/` (`feature:reports`; `feature:artifacts` removed from
  `src/lint/layers.json`) registers solely through `SquawkPluginApi`: project HTTP route bundle
  `reports` (`GET /reports`, `GET /reports/state`), live topic `reports`, server hook `reports`,
  and capability `reports`. `packages/api-client/src/reports-routes.ts` declares `ReportsAppType`
  with bidirectional compile-time parity (`src/server/contract-parity.reports.test.ts`).
- `src/features/webhooks/` (`feature:webhooks`) registers solely through `SquawkPluginApi`: CLI
  command `webhook`, launch part `webhooks` (order `20`), project HTTP route bundle
  `agent-webhooks` (`GET /agent-webhooks`, `POST /agent-webhooks/:webhook`), workspace HTTP route
  bundle `project-webhooks` (the five `/projects/:projectId/webhook(s)/*` routes), server hook
  `webhooks`, and capability `webhooks`. `packages/api-client/src/webhooks-routes.ts` declares
  `WebhooksAppType` with compile-time parity (`src/server/contract-parity.webhooks.test.ts`).
- `POST /runs/:id/notify`, `src/workspace/webhooks.ts`, and the run's `notify` field stay core.
  `POST /runs/:id/notify` stores `notify` and appends the `handoff` event; the webhooks feature
  listens to `run.event` to send `task.subscribed`. When `capabilities.webhooks` is absent,
  `POST /runs` and `POST /runs/:id/notify` refuse `notify: true` with `400`
  (`Webhooks are not available on this cockpit`), while `notify: false` still clears `notify`.
- Neither feature has an off-switch environment variable; `GET /api/v1/health` advertises
  `capabilities.reports: true` and `capabilities.webhooks: true` when loaded, and
  `packages/web/src/lib/capabilities.ts` hides the Reports navigation/route and webhook UI
  surfaces when the matching flag is absent.
- Zero non-test source files and zero shared testkits outside `src/features/reports/` and
  `src/features/webhooks/` import them (`cez/bundled-feature-import`, zero baseline).

## Consequences

- **Server and core decoupled from reports and webhooks.** All four outside importers of the
  reports index and all nine outside importers (plus one shared testkit) of webhooks are gone, and
  `feature:artifacts` is removed from `layers.json`. `layer-import.baseline.json` remains 70
  entries.
- **Squeal selection drops to the bundled-feature floor.** Moving `reports-index.ts`,
  `webhook.ts`, and `webhooks/cli.ts` behind plugin registration cut Squeal selection from 292 to
  144, 282 to 146, and 183 to 130 test files respectively on `main` (`d331164ce`, all
  `complete: true`).
- **Proven absent and present behavior.** Unit (`workflows/absent-reports-webhooks-features.test.ts`)
  and browser (`packages/web/e2e/reports-webhooks-absent.e2e.ts`) specs prove clean degradation
  when both folders are absent while artifacts continue to publish, list, and open. An isolated
  live run on a real `claude` CLI proves webhook delivery and report indexing when both are loaded.
- **Deferred work.** Moving user attachments onto the task file store as its second kind is
  tracked in hearsay-tools/squawk#4572; workspace-scoped live topics wait for their first feature
  user; moving Reports and webhook cockpit views into plugins waits for Step 6; webhooks retains
  its `src/task-cli/` dependency until `task-cli` moves; the plugin API remains unstable until
  Squawk installs plugin packages from npm or git (ADR 0070 section 7).

## Amendment (2026-12-13): Activity is the first workspace-scoped topic user

hearsay-tools/squawk#5313, slice S2 of the
[empty layer baseline](../../.ai/specs/2026-12-12-empty-layer-baseline.md) (hearsay-tools/squawk#5014).
The decisions above stand as recorded; this amendment changes three of them.

- **Workspace scope ships.** `registerLiveTopic` accepts `scope: 'workspace'` beside
  `scope: 'project'`. One id may hold one topic per scope: the bundled Activity feature registers
  `activity:workspace` and the `activity:project:` family under the id `activity`. A second
  registration for the same id and scope is refused. A workspace publisher factory must return a
  publisher, not a promise.
- **`activity` is no longer reserved.** Core keeps only `health` and `home`. Activity moved from
  core into the bundled feature `src/features/activity/`, which registers the topics, its store
  hook, its HTTP route and `capabilities.activity`.
- **Deferred work, updated.** The "workspace-scoped live topics wait for their first feature user"
  item above is done. The other deferred items stay as written.
