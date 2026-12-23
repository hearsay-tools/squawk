# Take Webhooks out of the package and give plugins the entries it needs

> **Status:** Accepted (product decisions 2026-12-22; epic hearsay-tools/squawk#5737). The compatibility job of section 6 comes with hearsay-tools/squawk#5750.

Design spec: [Webhooks as an external plugin](../../.ai/specs/2026-12-22-webhooks-external-plugin.md) (spec issue hearsay-tools/squawk#5738). Amends section 5 of [ADR 0087](0087-installable-plugins.md) and section 4 of [ADR 0075](0075-add-a-task-file-store-live-topics-and-bundled-reports-and-webhooks.md). The delivery rules of [ADR 0050](0050-deliver-opted-in-webhooks-as-a-best-effort-lifecycle-subscriber.md) and the trust step of ADR 0087 do not change.

## Context

[ADR 0087](0087-installable-plugins.md) made plugins installable and kept every built-in feature bundled. `VISION.md` principle 1 says that a feature which needs configuration and an external service ships as a plugin outside the package. Webhooks needs both. Its cockpit code is already a plugin component ([ADR 0085](0085-component-places.md)), but its server code imports 16 core files, and core names it in the task commands, the run record, the run lifecycle and the project config. Users have saved webhooks, subscribed tasks and old thread lines.

## Decision

### 1. Webhooks is not bundled

Webhooks lives in the public repository `hearsay-tools/squawk-plugin-webhooks` and ships as the npm package `@hearsay-tools/squawk-plugin-webhooks`. A user installs it with `hsq plugins install @hearsay-tools/squawk-plugin-webhooks`. The Squawk package holds no Webhooks product code.

The 6 runners and the other 11 built-in features stay bundled. This decision sets no name for a later plugin.

### 2. New stable entries

These additions are stable under the rules of ADR 0087 section 3:

| Entry | Addition |
| --- | --- |
| `@hearsay-tools/squawk/plugin/cli` (new) | Address, request, error and exit-code helpers of the `hsq task` commands, for a plugin command. It loads no HTTP server and no run store |
| `@hearsay-tools/squawk/plugin` | `squawkCommand` |
| `@hearsay-tools/squawk/plugin/feature` | `projectPluginData`, `setTaskOption`, `taskStatus`, `openTaskQuestion`, `componentAssets`, `cockpitNoteEventSchema`, `runIdParamSchema`, and the types `RunEvent` and `CockpitNotePayload` |
| `@hearsay-tools/squawk/plugin/test` | Transcript events, badges, row labels, task actions, new-task options, the launch prompt, CLI commands, and seeded task options, questions and project keys |
| `@hearsay-tools/squawk/cockpit-kit/test` | Declarations for `hasUnsentInput` and `trackTyping` |

The webhook constants leave `/plugin/contract/attention-constants` and `/plugin/contract/project-limits`, and `CockpitTaskSummary` loses `notify`. Both are breaking changes in a 0.x minor version.

### 3. Core keeps general mechanisms, not Webhooks names

- The run lifecycle reports `taskState`. It has the values that `webhookState` had.
- A task option of any plugin starts with `hsq task start --option <id>` and changes later with `setTaskOption`. Deliveries for a task are the option `webhooks`. The field `run.notify` goes.
- The plugin's `webhook` command gets the verbs `on` and `off`. The notify flags and the `notify` verb of `hsq task` go, with no alias. A task cannot use the new commands, as it cannot use the old one.
- A saved project entry can hold keys that a plugin owns. Core keeps them, does not read them, and never sends them to a browser: the project list sends named fields only.
- Any plugin can claim an old event type. Core hides a known old type that no plugin claims.

### 4. Saved data opens without a migration

The saved project keys stay where they are, and the plugin reads them. Core reads an old `notify: true` as the option `webhooks`, in the task record and in its stored summary. A saved task can hold 32 options, so the added option always fits; `POST /runs` still accepts 16. No saved transcript is changed or deleted. Old raw Webhooks lines are hidden until the plugin draws them.

### 5. A user with saved webhooks gets a notice

When a project has a saved webhook, no loaded plugin gives the command `webhook`, and the package is not installed, the cockpit, `hsq serve` and `hsq webhook` say that Webhooks is a plugin and print the install command. Squawk does not install it, because a person must accept a package first. Status changes before the install are not sent, and not sent later. A fresh Squawk shows nothing.

### 6. A break is found before a release

The plugin repository tests against published Squawk builds on each change and each day. The release candidate tests of Squawk install the released plugin into the candidate and run the plugin's own tests. A failure stops the release. The plugin's `engines.squawk` starts at the first Squawk that has all the entries of section 2. For a planned break, the plugin first releases a version that works with both Squawk versions.

## Changes to earlier decisions

| Document and section | Previous rule | Change |
| --- | --- | --- |
| ADR 0087 section 5 | All 6 runners and 12 built-in features stay bundled | Webhooks is not bundled. The 6 runners and the other 11 features stay |
| ADR 0087 section 3 | The list of stable entries | Extended by section 2 above |
| ADR 0075 section 4 | `POST /runs/:id/notify`, `src/workspace/webhooks.ts` and the run's `notify` field stay in core | The route and the module belong to the plugin. The field becomes a task option |
| ADR 0085 | The bundled Webhooks feature owns the `notify` option and the old event types | No option or old event type is reserved for a bundled feature |

## Consequences

- A user who needs webhooks installs one package. A user who does not has less code and fewer settings.
- The plugin and Squawk have separate releases. Each change to a stable entry must consider a released plugin, and the compatibility job checks it.
- A user with saved webhooks loses deliveries between the upgrade and the install. The notice says so.
- Scripts that use `--notify` or the `notify` verb of `hsq task` must change.
- Each later external plugin can use the same entries, test kits and compatibility job.

## Considered options

- **Keep Webhooks bundled and hide it until it is configured.** Rejected. The package still ships code for an external service, and no plugin outside this repository proves the plugin contract.
- **Install the plugin at the upgrade.** Rejected. It runs code that nobody accepted, and ADR 0087 makes no network call at start.
- **Release as a git tag with the built files.** Rejected. An installed tag never moves, so `hsq plugins update` finds nothing, and the repository must hold build output.
- **Keep the notify commands in core.** Rejected. Core would name one plugin in its task commands, and each command would fail without the plugin.
- **Keep the option id `notify`.** Rejected. Preview builds saved `pluginOptions.notify: true` for tasks that the user stopped later, so the value cannot be trusted.
- **Let core draw the old lines.** Rejected. Core would keep the Webhooks wording for ever. The lines return with the plugin.
