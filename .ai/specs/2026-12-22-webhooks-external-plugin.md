# Webhooks as an external plugin in its own repository
Status: done

Spec for epic hearsay-tools/squawk#5737, written under hearsay-tools/squawk#5738. The decisions are in [ADR 0088](../../docs/adr/0088-unbundle-webhooks.md), which amends section 5 of [ADR 0087](../../docs/adr/0087-installable-plugins.md). Builds on the [installable plugins spec](2026-12-21-installable-plugins.md), the [component places spec](2026-12-17-component-places.md) and [ADR 0085](../../docs/adr/0085-component-places.md).

## Goal

Webhooks leaves the Squawk package and becomes a plugin that a user installs. It needs a URL and an external service, so `VISION.md` principle 1 puts it outside the package. It is the first feature that Squawk does not bundle, and the first plugin in a repository of its own.

Three things must hold at the end:

- A fresh Squawk shows no Webhooks item and ships no Webhooks code.
- A user with saved webhooks learns that they must install the plugin. After the install, the saved webhooks work with no change.
- A Squawk change that breaks the released plugin fails a check before a Squawk release.

## Out of scope

- Code changes in hearsay-tools/squawk#5738. The slices W1–W8 below deliver them.
- Creating the repository and the npm package. The owner approves each on a card in W5.
- Filing the child issues. The planning task files them after the owner approves the drafts.
- Unbundling Reports or any other feature. Reports needs no configuration, so it stays bundled.
- The names of later plugins. This spec decides one name only.
- A plugin registry, an install from the cockpit, and an automatic install or update.
- New Webhooks behavior. Delivery, retries, payloads and screens stay as they are, except where this spec names a change.

## Done when

- **Outcome:** `hsq plugins install @hearsay-tools/squawk-plugin-webhooks` gives a user the settings field, the hand-off dialog, the new-task option, the badge, the `hsq webhook` command and the deliveries that the bundled feature gives today, with the webhooks and tasks they already saved.
- **Proof:** The W8 record shows an upgrade from 0.19.0 with saved webhooks: the notice, the install, one delivery and the old thread lines, each from a run against published packages. The compatibility job in `release-candidate-tests.yml` passes on a release candidate.
- **Failure:** A release candidate that breaks a stable entry which the released plugin uses must fail the compatibility job, and the release must stop. W7 proves it with a candidate that lacks one entry.

## Evidence

Measured on `1e48254c6`. Run each command from the repository root.

| Fact | Value | Command or source |
| --- | --- | --- |
| Outside imports in the baseline | 24 entries, 25 import statements, 16 files | `packages/cezar/src/lint/feature-folder-escape/webhooks.baseline.json`: count `entries`, sum `count`, count distinct `target` |
| Webhooks product code | 20 files, 2,170 lines | `git ls-files packages/cezar/src/features/webhooks \| grep -vE '\.test\.\|testkit' \| xargs wc -l` |
| Product files outside the folder that name Webhooks | 29 files, some in comments only | `git grep -il webhook -- 'packages/*/src/**' ':!packages/cezar/src/features/webhooks' \| grep -vE '\.test\.\|testkit\|\.json$\|/lint/'` |
| Public entries that the product code imports | 5 stable, 7 unstable | `git grep -hoE "'@hearsay-tools/squawk[^']*'" -- packages/cezar/src/features/webhooks`, without tests and testkits, compared with `ENTRY_STABILITY` in `packages/cezar/src/plugin/public-entries.ts` |
| npm package name and repository name | Both free on 2026-12-22 (HTTP 404) | `npm view @hearsay-tools/squawk-plugin-webhooks`; `gh api repos/hearsay-tools/squawk-plugin-webhooks` |
| `run.notify` and `hsq task notify` in the last release | Present in 0.19.0 | `git show v0.19.0:packages/cezar/src/task-cli/cli.ts` |
| `pluginOptions` in the last release | Absent in 0.19.0 | `git show v0.19.0:packages/contract/src/runs.ts` |
| Transcript format change | Lines saved since 2026-12-18 are `cockpit.note` events with their text; older lines are raw `handoff` and `webhook.*` events | Commit `f74b7f5c9`, not in 0.19.0 |

Four facts from the code change the plan:

1. **The baseline does not show every outside dependency.** `features/webhooks/prompt.ts` builds the `hsq webhook` command from `../../index.js` with `new URL`. That path does not exist next to an installed plugin, and the lint does not count it.
2. **The project list hides webhook tokens by name.** `toProjectListEntry` in `packages/cezar/src/workspace/projects.ts` removes the `webhook` and `webhooks` keys and sends every other key to the browser. If core only forgets the two keys, saved URLs and tokens reach the browser.
3. **An installed Webhooks plugin cannot load today.** `core/cockpit-places/legacy-webhooks-compat.ts` gives the `notify` option and the `handoff` and `webhook.*` event types to the bundled feature only.
4. **`hsq webhook` and `hsq task` use two different addresses inside a task.** `hsq webhook` calls the cockpit address. `hsq task` calls the private session controller, and that controller refuses `POST /runs/:id/notify` for a task (`denied_scope`, `core/task-actor-policy.test.ts`). A plain move of the notify command would let an agent turn deliveries on.

Contract barrel check for the new names: no module of `packages/contract/src/index.ts` exports `TaskState`, `TASK_STATES` or `deriveTaskState` (`git grep -nE "\b(TaskState|TASK_STATES|deriveTaskState)\b" -- packages/contract/src`).

## Decisions

### Owner decisions (2026-12-22)

| # | Question | Choice |
| --- | --- | --- |
| 1 | Repository name and visibility | `hearsay-tools/squawk-plugin-webhooks`, public, MIT license |
| 2 | Release form and install source | npm package `@hearsay-tools/squawk-plugin-webhooks`, installed with `hsq plugins install @hearsay-tools/squawk-plugin-webhooks` |
| 3 | What a user with saved webhooks sees after the upgrade | A notice in the cockpit and in the terminal |
| 4 | Task notify commands | They move to the plugin, under `hsq webhook` |
| 5 | Old Webhooks lines in task threads | The plugin draws them. Without it they stay hidden, and no saved transcript changes |
| 6 | Id of the new-task option | `webhooks`, not `notify` |

**The name.** A user who reads `squawk-plugin-webhooks` on npm or GitHub sees that it is a Squawk plugin and what it does. The repository, the package and the plugin id in `hsq plugins` are then the same word. Reports is not an external plugin, so its package name is not a rule for this one. The names of later plugins are not decided here.

**The release form.** `hsq plugins update` fetches the stored source again. A plain npm name follows new versions. A git tag stays at the version it names. GitHub Actions publishes with npm trusted publishing (OIDC), so the repository holds no npm token. npm needs the package to exist before it accepts a trusted publisher, so the owner publishes or reserves it once in W5.

### 1. Outside imports

Each row gives the baseline target one result. "Stable" means that a stable entry gives it today. "Kit" means a new export on a stable entry. "Moves" means that the code goes to the plugin. "Dropped" means that the plugin does not need it.

| Core file | Imported by | Imported symbols | Result |
| --- | --- | --- | --- |
| `core/product-env.ts` | `cli.ts`, `routes.ts`, `webhook.ts` | `productEnv` | **Stable:** `@hearsay-tools/squawk/plugin` |
| `home/home.ts` | `routes.ts`, `webhook.ts` | type `Home` | **Stable:** `ServerPluginContext['home']` from `/plugin` |
| `runs/store.ts` | `server-plugin.ts`, `webhook.ts` | types `RunStore`, `RunRecord` | **Stable:** `ServerProjectHandle['store']` and its methods, from `/plugin` |
| `runs/ports.ts` | `webhook.ts` | types `RunAccess`, `RunEventLog`, `RunLookup`, `RunWrites` | **Stable:** the same store type |
| `runs/lifecycle.ts` | `webhook.ts` | types `RunLifecycleEvents`, `RunLifecycleSource` | **Stable:** `RunLifecycleEvents` from `/plugin`, and `store.lifecycle` |
| `task-cli/cli.ts` | `cli.ts` | `EXIT` | **Kit:** new entry `/plugin/cli` |
| `task-cli/discovery.ts` | `cli.ts` | `resolveCockpit`, `DiscoverOptions` | **Kit:** `/plugin/cli` |
| `task-cli/http.ts` | `cli.ts` | `invalidResponse`, `refuse`, `request`, `TaskCliError`, `Cockpit`, `HttpResult` | **Kit:** `/plugin/cli` |
| `workspace/config.ts` | `routes.ts` | `loadWorkspaceConfig`, `mergeWriteWorkspaceConfig`, `StoredProjectWebhook`, `WorkspaceProject` | **Kit:** `projectPluginData` on `/plugin/feature`. The webhook type **moves** |
| `workspace/registry-entry.ts` | `launch-part.ts`, `webhook.ts` (import and re-export) | `registryEntry` | **Kit:** `projectPluginData` |
| `task-cli/projections.ts` | `webhook.ts` | `projectStatus` | **Kit:** `taskStatus` on `/plugin/feature` |
| `runs/event-history.ts` | `webhook.ts` | `deriveRunContextEvents` | **Kit:** `openTaskQuestion` on `/plugin/feature` |
| `home/identity.ts` | `routes.ts` | `productIdentity().command` | **Kit:** `squawkCommand` on `/plugin` |
| `workspace/webhooks.ts` | `launch-part.ts`, `routes.ts`, `server-plugin.ts`, `webhook.ts` | the whole module | **Moves** |
| `workspace/projects.ts` | `routes.ts` | `toProjectListEntry`, `probeProjectStatus` | **Dropped:** the screen does not read the `project` field of the answers |
| `project-paths.ts` | `webhook.ts` | `projectPaths` | **Dropped:** only the class `TaskWebhooks` uses it, and only tests use that class |

The `../../index.js` path in `prompt.ts` becomes `squawkCommand()` too.

### 2. New and changed stable entries

| Entry | Addition | Why |
| --- | --- | --- |
| `/plugin/cli` (new, stable) | `EXIT`, `TaskCliError`, `request`, `refuse`, `invalidResponse`, `resolveCockpit`, `resolveSessionCockpit`, `hasTaskSessionCredential`, `resolveTaskId`, `workerParent` and the types `Cockpit`, `HttpResult`, `DiscoverOptions` | A plugin command needs the same address, errors and exit codes as `hsq task`. The entry loads no HTTP server and no run store |
| `/plugin` | `squawkCommand()` | The shell-quoted command that starts the running Squawk, for text that a plugin gives to an agent |
| `/plugin/feature` | `projectPluginData(project, keys)` | Reads and changes the plugin's own keys of a saved project entry |
| `/plugin/feature` | `setTaskOption(store, runId, option, value)` | Changes one accepted task option after the start, on a running or a finished task |
| `/plugin/feature` | `taskStatus(run, url, question?)` | The projection that `hsq task status` prints, so the `task` field of a delivery keeps its shape |
| `/plugin/feature` | `openTaskQuestion(store, runId)` | The question that a task waits on, from a card or from the transcript |
| `/plugin/feature` | `cockpitNoteEventSchema`, `runIdParamSchema` and the types `RunEvent`, `CockpitNotePayload` | A transcript translator and a task route need them |
| `/plugin/feature` | `componentAssets(moduleUrl)` | `bundledComponentAssets` with a name that fits an installed plugin |
| `/plugin/test`, `/cockpit-kit/test` | See [section 7](#7-tests) | The plugin tests run outside this repository |

Rules for `projectPluginData`:

- `keys` names every key that belongs together. Webhooks passes `webhooks` and the old `webhook`, so that one write stores the list and deletes the old key.
- It refuses a key that the core project schema defines.
- `read()` answers the raw saved values. `update(change)` runs under the home config lock and writes the file once.
- `change` is synchronous, because it runs under the lock. It returns the full new set of the named keys: a named key that is absent from the result is deleted. A result of undefined writes nothing. A returned key that the caller did not name is refused.
- The values never leave the server through a core route. `toProjectListEntry` changes to a list of named fields **before** core forgets the two keys. A test saves an unknown key with a token and proves that no project route sends it.

Rules for `setTaskOption`:

- `option` is the definition that the plugin passed to `registerCockpitNewTaskOption`. An id cannot show which plugin calls, so `setTaskOption` compares the definition with the live registration.
- It writes only `pluginOptions.<option.id>`, and only for an option that the calling plugin registered. It refuses a definition that no plugin registered, and a definition with the id of an option that another plugin registered.
- It changes an option that the task already has, also when the map is full.
- It adds an option only when the saved map has room. Turning off an option that the task does not have writes nothing.

**Two limits for options.** Today one schema, `pluginOptionsSchema`, limits `POST /runs`, the saved task and its summary to 16 options. A saved task with 17 options would not open at all. An old task can have 16 options and also `notify: true`, and the user can turn deliveries on after the start. So W2 splits the limit: `POST /runs` keeps 16 under its own request schema, and `pluginOptionsSchema` allows 32 in the saved task and the summary. `setTaskOption` checks the new map with `pluginOptionsSchema`, so W1 needs no file of W2.

**Unstable entries.** The plugin must not import an unstable entry, because any release can change it. The seven that it imports today go as follows:

| Unstable entry | Symbols | Result |
| --- | --- | --- |
| `/plugin/contract` | types only | Derived from the stable entries, or moved with the webhook schemas |
| `/plugin/contract/attention` | `DEFAULT_WEBHOOK_TRIGGERS` | Moves to the plugin |
| `/plugin/contract/events` | note schema and type, run id parameter | `/plugin/feature` |
| `/plugin/contract/pending-ask` | `openQuestionCardAsk`, `pendingAskOf` | `openTaskQuestion` |
| `/plugin/contract/projects` | webhook request and answer schemas | Move to the plugin, written with `z` from `/plugin` |
| `/plugin/contract/run-requests` | `notifyRunInputSchema` | Moves to the plugin |
| `/plugin/contract/waiting-on` | `asksQuestion` | `openTaskQuestion`, and `asksQuestion` in the lifecycle snapshot |

**Breaking changes to stable entries.** `WEBHOOK_TRIGGERS`, `DEFAULT_WEBHOOK_TRIGGERS` and `WebhookTrigger` leave `/plugin/contract/attention-constants`. The `PROJECT_WEBHOOK*` limits and `AGENT_REPORT_MESSAGE_MAX_LENGTH` leave `/plugin/contract/project-limits`. `CockpitTaskSummary` loses `notify`. ADR 0087 allows this in a 0.x minor version. Each pull request title carries `!`.

### 3. Names in core

| Name | Today | Result |
| --- | --- | --- |
| `POST /runs/:id/notify` | In the plugin's route bundle; its input schema is in the contract | The route stays in the plugin. The schema moves there. Without the plugin the route answers 404 |
| `hsq task notify <task>` | Core task CLI | Removed. The plugin has `hsq webhook on <task> [--message <text> \| --message-file <path>]` and `hsq webhook off <task>` |
| `hsq task start --notify`, `--no-notify`, `hsq task send --notify` | Core task CLI | Removed, with no alias. Core gets `hsq task start --option <id>`, which can repeat and which turns on one new-task option of any plugin |
| `webhookState` in the lifecycle snapshot | `runs/lifecycle.ts`, from `deriveWebhookState` in `packages/contract/src/attention.ts` | Core keeps the state under a neutral name: `taskState`, `TaskState`, `TASK_STATES`, `deriveTaskState`. The states and their values stay the same. The map from each status to a state stays complete, so a new status does not compile until it has a state. The default triggers move to the plugin |
| `run.notify` | Contract, run decoder, run store, task summary | Replaced by `pluginOptions.webhooks`. Core reads the old field, see [section 4](#4-saved-data) |
| `run.webhook` (last outcome) | Contract and run decoder | Dropped. No screen or command reads it, and the thread shows each failed delivery |
| `webhook` and `webhooks` in a saved project | Schema and salvage in `workspace/config.ts` | The schema and the salvage move to the plugin. Core keeps the keys in the file and does not read them |
| `notify` option, `handoff` and `webhook.*` event types | Reserved for the bundled feature in `core/cockpit-places/legacy-webhooks-compat.ts` | The reservation goes. The plugin claims the event types as any plugin does. Core still accepts `handoff`, which has no dot, and still hides an old type that no plugin claims |
| `webhooks` capability | Registered by the feature | The plugin registers it. Core does not reserve it |
| `WebhooksAppType` in `packages/api-client` | Route types for the parity test | Deleted |

Three names stay in core, because they read data that core saved before: the old `run.notify` field, the old event types, and the check for saved webhooks behind the notice.

**A task cannot turn deliveries on.** `hsq webhook on` and `off` must stay refused inside a task. They use the session address when `hasTaskSessionCredential` is true, and refuse when `HSQ_TASK_ID` is set without that credential. `hsq webhook list` and `send` keep the cockpit address, because agents use them. `hsq webhook on` for a worker task is refused and names the parent task, as today.

**Why the option id is `webhooks`.** Preview builds save `pluginOptions.notify: true` at the start and do not change it when the user stops the deliveries. With the id `notify`, a stopped task would look like a subscribed one. The new id has no old values.

### 4. Saved data

| Data | Without the plugin | With the plugin |
| --- | --- | --- |
| `webhooks` list in the project entry | Stays in the file. No migration | Read and salvaged by the plugin, entry by entry, as today |
| Old single `webhook` key | Stays in the file | Reads as one webhook with the id `task-webhook` and the name "Task webhook". The first change stores the list and deletes the old key in one write |
| `notify: true` on a saved task | Reads as `pluginOptions.webhooks: true` when `pluginOptions.webhooks` is absent | The task is subscribed. After the upgrade, only `pluginOptions.webhooks` decides |
| `pluginOptions.notify` from a preview build | Ignored | Ignored |
| `cockpit.note` lines (saved since 2026-12-18) | Visible | Visible |
| Raw `handoff` and `webhook.*` lines (saved before) | Hidden. The transcript file does not change | Visible, drawn by the plugin's translator |

Each saved task holds two copies of `notify`: one in the record and one in the stored summary that the task lists read. One function maps both, before a schema drops the old field:

| Reader | Copy | Covers |
| --- | --- | --- |
| `upgradeLegacyRunRow` in `runs/legacy-run-rows.ts` | Record | The run store, and each read-only decode of a record |
| `parseStoredSummary` in `runs/run-summary-page.ts` | Summary | Task lists, peer tasks, archive, artifacts, branch owners and repository scope |
| `parseSummary` in `runs/run-index.ts` | Summary | Projects that are not open in this process |

A test saves one finished task with `notify: true` in both copies, and expects the same option from all three readers without a write.

The mapping adds at most one option to at most 16, so the result fits in the saved limit of 32.

The translator needs one more rule. A `handoff` line says "Handed off" or "Note sent", and the difference depends on the line before it. Core today replays an old hand-off note into the translator with code that names Webhooks. The new rule is general: when a note's `evidence.type` is an event type that a plugin claims, core passes that evidence to that plugin's translator only, and ignores what the translator returns.

**Return to an older Squawk.** The saved project keys are the same, so the older Squawk works with its bundled Webhooks. It reads the old `notify` field as it was at the upgrade. A subscription that the user changed after the upgrade has the older value there.

### 5. The notice

Core shows the notice when all three conditions hold:

- at least one project entry has a saved webhook: `webhooks` holds an entry with a `url`, or `webhook` has a `url`;
- no loaded plugin registered the command `webhook`;
- `<config>/plugins.json` holds no package `@hearsay-tools/squawk-plugin-webhooks`. With such a record, the plugin is installed but skipped, and the message of hearsay-tools/squawk#5736 gives the reason.

The second condition uses the command, not a plugin id. A user can rename an installed plugin with `--name` or copy a folder by hand.

Text:

> Webhooks is now a plugin. 2 projects have saved webhooks, and Squawk sends nothing to them. On the host, run `hsq plugins install @hearsay-tools/squawk-plugin-webhooks`, then restart Squawk.

| Place | Behavior |
| --- | --- |
| Cockpit | A banner with **Dismiss**. It uses the element that hearsay-tools/squawk#5736 adds for skipped plugins, so this epic does not change the shell files that hearsay-tools/squawk#5567 owns. The server sends the number of projects, never a URL, a name or a token |
| `hsq serve` | Prints the same text once at start |
| `hsq webhook …` | Prints the same text to stderr and exits 1, in place of "unknown command". The check runs before Squawk parses the flags, so `hsq webhook send x --message y` gives the notice and not an option error |

**Dismiss** hides the banner in that browser and keeps the saved webhooks. The banner comes back when the number of projects grows.

Status changes between the upgrade and the install are not sent, and are not sent later. The plugin subscribes to changes that happen after it loads, as the bundled feature does after a restart.

Squawk does not install the plugin by itself. ADR 0087 requires that a person accepts the files of a package before its code runs.

### 6. The repository

`hearsay-tools/squawk-plugin-webhooks` holds:

- `src/` with the server code, `src/screen/` with the settings field and the dialog, and `test/`;
- a `package.json` with `engines.squawk`, no runtime `dependencies`, and `@hearsay-tools/squawk` in `devDependencies` (ADR 0087 refuses a package that ships a copy);
- a build that makes the plugin module, the browser module and its CSS, as `plugins/reports/` does;
- a CI workflow, a daily workflow and a release workflow. All actions are pinned to a commit. Only the publish job has `id-token: write`, and it runs no build.

**The version range.** The lower bound of `engines.squawk` is the first version that ships W4, because W4 completes the stable entries that the plugin needs. W5 knows this version when it publishes. The version that ships W6 cannot be the bound, because W6 waits for the published plugin. W5 writes the exact range after hearsay-tools/squawk#5736 decides how a prerelease version matches.

A Squawk between W4 and W6 accepts the plugin but still has its own copy. The loader loads the bundled features first, and refuses all registrations of a plugin when one of them conflicts. So the bundled copy continues, and Squawk lists the plugin as skipped. The plugin loads after the upgrade to W6, with no new install.

### 7. Tests

**In the plugin repository**, on each change and each day, against the npm tags `nightly` and `latest`:

| Level | How |
| --- | --- |
| Server | `@hearsay-tools/squawk/plugin/test`, with no private import |
| Screens | `@hearsay-tools/squawk/cockpit-kit/test` |
| Browser | Start the published Squawk with an empty `HSQ_HOME`, install the built plugin from its folder, and drive the settings field, the dialog, the option and the badge with Playwright |

The `latest` leg starts when a stable Squawk without bundled Webhooks exists. The private browser harness of this repository is not published, so the plugin has its own runner.

W3 adds what the server test kit lacks: read and append transcript events, read the public transcript, badges and row labels, task actions, new-task options, the launch prompt, one CLI command run, task options and open questions on a seeded task, and saved plugin keys on the project. It also declares `hasUnsentInput` and `trackTyping`, which `/cockpit-kit/test` exports today without types.

**In this repository**, a new job in `release-candidate-tests.yml` catches a break before a release:

1. It reads the `latest` version of the plugin from npm and checks out the matching tag of the plugin repository.
2. It installs the Squawk candidate from npm into that checkout.
3. It installs the released plugin package into the candidate, and runs the server, screen and browser tests of that tag.

Release calls this workflow for each release candidate and does not publish when it fails. Nightly calls it each night, so a break shows within a day. The job has `contents: read` and no secret.

If `engines.squawk` of the released plugin excludes the candidate, the job fails. A user would otherwise lose the plugin at the upgrade.

The candidate must have no bundled copy, or it refuses the plugin. So W7 merges after W6.

**A planned break** has an order: the plugin first releases a version that works with the old and the new Squawk, then the Squawk change merges.

**What moves and what stays**

| Test | Result |
| --- | --- |
| `features/webhooks/**` tests (10 files, 2,064 lines) | Move, rewritten on the public kits |
| `server/{task-webhook-api,task-webhook-api-engine,project-webhooks-api}.test.ts`, `workflows/agent-webhooks-prompt.test.ts`, `packages/contract/src/project-webhooks.test.ts` | Move |
| `server/contract-parity.webhooks.test.ts` | Deleted with `WebhooksAppType` |
| `packages/web/e2e/task-handoff.e2e.ts` | Moves |
| `packages/web/e2e/{task-actions,task-header-phone,live-preview,quick-list,supervisor-cards,component-places}.e2e.ts` | Stay. Their Webhooks parts use the small test plugin of `component-places-plugin.testkit.ts` or go |
| `workflows/absent-reports-webhooks-features.test.ts`, `packages/web/e2e/reports-webhooks-absent.e2e.ts` | Stay for Reports. The Webhooks part becomes the test of a fresh Squawk and of the notice |

## Plan

### Order

hearsay-tools/squawk#5735 and hearsay-tools/squawk#5736 come first. They change `plugin/installer.ts` and `plugin/loader.ts`, and W6 needs the skipped-plugin element.

| Slice | Repository | Work | After |
| --- | --- | --- | --- |
| W1 | `hearsay-tools/squawk` | Kit additions, `/plugin/cli`, and the project list with named fields | hearsay-tools/squawk#5735, hearsay-tools/squawk#5736 |
| W2 | `hearsay-tools/squawk` | `taskState`, `pluginOptions.webhooks`, open event types | hearsay-tools/squawk#5735, hearsay-tools/squawk#5736 |
| W3 | `hearsay-tools/squawk` | Test kits | hearsay-tools/squawk#5735, hearsay-tools/squawk#5736 |
| W4 | `hearsay-tools/squawk` | Webhooks on stable entries only, the commands move, the baseline goes from 24 to 0 | W1, W2, W3 |
| W5 | `hearsay-tools/squawk-plugin-webhooks` | Create the repository, move the code and tests, publish 1.0.0 | W4 in a nightly build |
| W6 | `hearsay-tools/squawk` | Remove Webhooks and add the notice, in one pull request | W5 published |
| W7 | `hearsay-tools/squawk` | Compatibility job | W6 |
| W8 | `hearsay-tools/squawk` | Upgrade proof, `Status: done`, close the epic | W7 |

W1, W2 and W3 can run together. Each other slice waits for the slice before it, so it can edit the same files again.

W4 leaves a working bundled Webhooks that uses only what an installed plugin can use. The move in W5 is then a copy, not a rewrite. W6 removes the feature and adds the notice together, so no build exists that drops deliveries without a word.

Between W5 and W6, a published nightly still has the bundled copy. The CI of the plugin removes `dist/features/webhooks` from the Squawk it installs, as the Reports browser proof does. The version range admits that Squawk, so the install and the start work.

### File sets

| Slice | Files |
| --- | --- |
| W1 | `packages/cezar/src/plugin/{index,feature,public-entries,resolve-hook}.ts`; new `plugin/cli-kit.ts` (the entry `/plugin/cli`; `plugin/cli.ts` is the `hsq plugins` command), `workspace/project-plugin-data.ts`, `runs/task-options.ts`, `home/squawk-command.ts`; `workspace/projects.ts`; `packages/cezar/package.json`; `packages/cezar/scripts/check-pack.mjs`; `pack-check.ts`; their tests |
| W2 | `packages/contract/src/{attention,attention-constants,runs}.ts`; `packages/cezar/src/runs/{lifecycle,run-decode,legacy-run-rows,run-summary-page,run-index,store}.ts`; `core/cockpit-places/{legacy-webhooks-compat,run-hooks-staging,run-options,transcript,primitives}.ts`; `task-cli/operations.ts`; `features/webhooks/{index,webhook,new-task-option,task-badges,transcript}.ts`; `docs/plugins.md`; their tests |
| W3 | `packages/cezar/src/plugin/test-kit.ts`; `packages/web/src/plugin-kit/{test.tsx,test-public.d.ts}`; their tests |
| W4 | `packages/cezar/src/features/webhooks/**`; `workspace/{webhooks,config}.ts`; `task-cli/{cli,operations}.ts`; `packages/contract/src/{projects,project-limits,run-requests,runs,attention,attention-constants}.ts`; `runs/run-decode.ts`; `packages/api-client/src/{index,webhooks-routes,activity-routes}.ts`; the server and workflow tests of [section 7](#7-tests); `lint/feature-folder-escape/webhooks.baseline.json`; `docs/configuration.md` |
| W5 | The new repository only |
| W6 | Delete `features/webhooks/**` and its tests; new `packages/cezar/src/workspace/saved-webhooks-notice.ts`; `cli-dispatch.ts`; `serve-command.ts`; `packages/contract/src/health.ts`; the cockpit element of hearsay-tools/squawk#5736; `packages/cezar/src/lint/**`; `squeal.config.json`; `.ai/scripts/browser-plugins.mjs`; `.ai/scripts/cockpit-audit-screenshots/**`; `packages/web/e2e/**`; `docs/{plugins,mobile}.md`; ADR 0050, 0075, 0087 and 0088 |
| W7 | `.github/workflows/release-candidate-tests.yml`; new `scripts/release-plugin-compat.mjs` and its test; `docs/publishing.md` |
| W8 | This spec; the roadmap |

`packages/cezar/src/cli-references.test.ts` refuses a verb in `docs/` that no command has. W4 therefore adds the verbs `on` and `off` before `docs/` names them, and W6 removes the `webhook` list from that test.

W1 documents its additions in the declarations of the entries. `docs/plugins.md` belongs to W2 while the first three slices run. W4 adds the kit sections to it.

Each code slice proves its cases with tests. W2 and W4 change saved data or a public command, so their pull requests name the break in the title.

## Case tables

### Users and hosts

| Case | Behavior |
| --- | --- |
| Fresh Squawk | No notice, no Webhooks item, no new file. `hsq webhook` answers "unknown command" |
| Saved webhooks, no plugin | The notice in all three places. Nothing is sent |
| Plugin installed, but skipped for its version, digest or trust | The skipped-plugin message of hearsay-tools/squawk#5736 shows the reason, and no notice shows beside it. `hsq webhook` prints the reason at start and then "unknown command" |
| Plugin installed with `--name`, or copied by hand | No notice, because the command `webhook` exists |
| Another plugin registers the command `webhook` | No notice. The user chose a different plugin for that command |
| Damaged saved webhook beside a good one | The plugin drops the damaged one when it reads, as today. The file keeps it until the next change in the settings |
| Only damaged saved webhooks, with no `url` | No notice, because there is nothing to send to |
| Workspace config missing or unreadable | No notice. Squawk starts as it does today |
| The user deleted all webhooks before the upgrade | No notice. Old raw lines stay hidden without the plugin |
| Task subscribed before the upgrade, running during it | Changes before the install are not sent. After the install and the restart, the next change is sent |
| Task stopped before the upgrade | Stays stopped, also when a preview build left `pluginOptions.notify: true` |
| Finished task subscribed before the upgrade, never written since | The task list and the task page both show the subscription. This holds also for a project that is not open |
| Old task with 16 options and `notify: true` | Opens with 17 options: the 16 old ones and `webhooks: true` |
| Task with 32 saved options, one of them `webhooks` | `hsq webhook on` and `off` both work |
| Task with 32 saved options, none of them `webhooks` | `hsq webhook on` is refused, and the message names the limit. `off` changes nothing and succeeds |
| `POST /runs` with 17 options | HTTP 400, as today |
| Finished task, `hsq webhook on` | Works, as `hsq task notify` does today |
| Return to an older Squawk | See [section 4](#4-saved-data). A preview build from before W2 does not open a task that has more than 16 saved options. The stable release 0.19.0 ignores the field and opens it |
| Remote host | Each server needs the plugin. The browser loads the component from the main server only (ADR 0085). A host without it shows its own notice in its own cockpit |
| Hosted cockpit | The notice shows. Its command runs on the host, because no route installs a plugin |
| `hsq webhook send` in a script, no plugin | Notice on stderr, exit 1, nothing on stdout. Exit 1 is the "not delivered" code of that command today |
| `hsq webhook` inside a task, no plugin | Same text. hearsay-tools/squawk#5735 refuses the install inside a task, so an agent cannot act on it |
| `hsq webhook on` or `off` inside a task | Refused, nothing changes |
| `hsq task start --option webhooks`, no plugin | HTTP 400 for an unknown task option. No task starts |
| `hsq task start --option webhooks`, no saved webhook | HTTP 400 with the hint to add a webhook, as `--notify` gives today |
| `hsq task start --option <id>` inside a task | Refused. A task cannot send plugin options (`server/task-actor-routes.ts`) |
| `hsq task start --notify` in an old script | Unknown option, exit 64. The release notes name the new command |
| Plugin installed on a Squawk before W4 | The version range excludes that Squawk, so the install refuses it. The bundled copy continues |
| Plugin installed on a Squawk between W4 and W6 | The install works. At start the bundled copy keeps the command `webhook`, and the plugin is skipped with that reason. After the upgrade to W6 the plugin loads |
| Plugin removed | The notice returns when saved webhooks exist. Saved webhooks and tasks stay |
| Two servers with one home, one restarted | The old process keeps the code it loaded. Each process decides the notice for itself |

### Crash consistency

| Transition | Persisted writes in order | Interruption boundary | State left on disk | Recovery | Recovered state |
| --- | --- | --- | --- | --- | --- |
| Turn deliveries on or off for a task | 1. `pluginOptions.webhooks` in the run row. 2. The `cockpit.note` line in the transcript | Between 1 and 2 | The option has its new value; the thread has no line | None at restart. The badge and the menu read the option | Deliveries follow the option. The thread lacks one line, and the hand-off delivery is not sent. `hsq webhook on` again sends it. Same as today |
| Change the saved webhooks | One write of the workspace config under the home lock, which also deletes the old `webhook` key | None: the file is replaced by a rename | The old or the new file | Not needed | The old or the new list |
| Read an old `notify` field | None. The mapping runs on each read, and the next write of the row stores the result | None | The old row, or the new row | Repeated reads give the same answer, with or without a live session | `pluginOptions.webhooks: true`, in the record and in the summary |

Deliveries that wait in memory are lost at a restart, as today (ADR 0050).

### Layer-move checklist

| Moved or removed edge | Callers of the moved code | Required order | Test fixtures without the new attach point |
| --- | --- | --- | --- |
| The 24 baseline edges, with the symbols of [section 1](#1-outside-imports) | `workspace/webhooks.ts` has callers only in `features/webhooks/` and its tests | The server hook attaches before recovery, and waits for the cockpit origin before the first delivery. `onProjectStoreOpened` and `cockpitOrigin` give both to an installed plugin | `home/runtime-services.test.ts` builds `TaskWebhooks` directly. It changes to the server hook, or goes |
| `task-cli/operations.ts` `setTaskNotify` and its two callers in `task-cli/cli.ts` | `hsq task notify`, `hsq task send --notify` | `send --notify` turned deliveries on before the message. A script now runs `hsq webhook on` first | `task-cli/cli.testkit.ts` and the `cli*.test.ts` files that pass `--notify` |
| `toProjectListEntry` with a list of named fields | `server/projects-routes.ts`, `workspace/projects.ts`, `hsq projects` | In W1, before W4 removes the keys from the schema | Tests that expect an unknown key in the project list |

### Removed rule text

W6 changes this text, when Webhooks really leaves. Until then the text is true.

| Text | Place | Result |
| --- | --- | --- |
| "All 6 runners and 12 built-in features — including **Reports** — stay bundled" | ADR 0087 section 5 | Moved to ADR 0088: Webhooks is not bundled, the others stay |
| "All 6 runners and 12 built-in features stay bundled" | Installable plugins spec, Out of scope | Dropped as a rule; the spec is `done` and records that epic |
| "`POST /runs/:id/notify`, `src/workspace/webhooks.ts`, and the run's `notify` field stay core" and the bundled `webhooks` bullets | ADR 0075 section 4 | Moved to ADR 0088 |
| Implementation and coverage links | ADR 0050 | Moved to the plugin repository. The delivery rules of ADR 0050 stay |
| "Only bundled Webhooks owns `notify`" | `docs/plugins.md` | Dropped in W2: the reservation goes |
| The Webhooks example link and the bundled `webhooks` mention | `docs/plugins.md` | Moved: the links point to the plugin repository |

## W8 record

All slices are merged: W1 hearsay-tools/squawk#5760, W2 hearsay-tools/squawk#5755, W3 hearsay-tools/squawk#5777, W4 hearsay-tools/squawk#5785, W6 hearsay-tools/squawk#5793, W7 hearsay-tools/squawk#5796. W5 is [hearsay-tools/squawk-plugin-webhooks](https://github.com/hearsay-tools/squawk-plugin-webhooks), with 1.0.1 on npm.

The upgrade proof is on hearsay-tools/squawk#5751, with the commands and pictures. It ran on 2026-12-24 with published packages only: 0.19.0, then 0.19.0-pr5796.11936, then the plugin. The full run used the plugin 1.0.0. The install, delivery and saved-data steps ran again with 1.0.1.

| Step | Result |
| --- | --- |
| Upgrade, no plugin | The notice shows in the cockpit, at the start of `hsq serve` and on `hsq webhook`. A status change of a subscribed task sends nothing |
| Plugin installed, Squawk restarted | The notice goes. The subscribed tasks keep the option, and a stopped task stays stopped. The next change goes out with the saved token, for the list and for the old single key |
| Saved data | The saved webhooks and the transcripts of the finished and the stopped task are byte-equal to 0.19.0. The plugin draws their old lines. Core adds two lines to a task that waits on a question, because it turns the question into a card |
| Browser | The settings field, the dialog, the new-task option and the badge work at 1280×800 and 360×640, light and dark |

The proof found one defect. With the plugin 1.0.0 a question gave two deliveries, `task.status` and then `task.question`, where 0.19.0 gives only `task.question`. The bundled Webhooks did the same since hearsay-tools/squawk#5246, before this epic, because Squawk saves the wait of a card before the card. The plugin 1.0.1 sends one `task.question` (hearsay-tools/squawk-plugin-webhooks#4).

The compatibility job is proven both ways. In the [nightly of 2026-12-24](https://github.com/hearsay-tools/squawk/actions/runs/51563900497/job/159372306553) it passed with Squawk 0.19.0-nightly.20261224.123 and the plugin 1.0.1: 199 server and screen tests and 5 browser tests. A candidate without the entry `./plugin/cli` fails it. That run and its output are in hearsay-tools/squawk#5796, section Evidence.

## Risks

- **A stable entry is a promise.** W1 adds one entry and several exports. Each has one user today. Keep them small, and add none that the table does not name.
- **The plugin and Squawk release apart.** The compatibility job covers the newest plugin only. A user who does not update the plugin can meet a newer Squawk; `engines.squawk` then skips it with a message.
- **npm must be set up by the owner.** W5 stops without it.
