# Core layer map (hearsay-tools/squawk#3706)
Status: active

Step 0 of [the plan](2026-11-18-plugin-core-roadmap.md) that makes Squawk a small core with
features built as plugins. This step writes the line down and stops new leaks. It moves no code.
The rule and its three binding rules are in
[ADR 0065](../../docs/adr/0065-define-the-core-by-a-layer-map.md). This spec keeps the layers,
the owner's layer calls and the measurement.

## Goal

Every non-test source file under `packages/cezar/src` has one layer. Any direct import from a
`core` file into a feature or runner file in the rule's static scope fails `npm run lint`,
including type imports. There are no exceptions ([ADR 0079](../../docs/adr/0079-enforce-the-core-layer-without-exceptions.md)).

## Product decisions (owner, 2026-11-16, updated through step 5)

1. **Task supervision.** The temporary `feature:workers` classification of `delegation/`
   and `worker-scope/` ended with the [task supervision track](2026-11-30-task-supervision-primitives.md).
   Core owns the task primitives and process scope. Workers and conversations are separate
   bundled features ([ADR 0078](../../docs/adr/0078-supervise-tasks-through-the-task-api-and-bundled-features.md)).
2. **Wait kinds.** The wait engine stays in core. `workflows/run/wait-kinds.ts` registers
   `human`, `card`, `timer`, `process` and the core `task` wait that replaced `worker` and
   `peer`. The shell also registers the runner's `subagent` wait. The bundled features
   `pull-requests`, `github` and `conversations` register `pr`, `workflow_run` and `request`,
   respectively. The engine uses the sealed registry, not a direct import of a PR watcher.
   The layer rule checks imports, not branches.
3. **Agent tools.** `squawk_ask`, `squawk_done` and `squawk_wait` are core. The preview tools and the
   schedule tools belong to their features.
4. **Type-only imports count.** A type still ties two layers, and the fix (move the type to
   core) is cheap.

## Layers

[The map](../../packages/cezar/src/lint/layers.json) is authoritative. Paths start at
`packages/cezar/src/`. The longest matching path wins. Examples at step 5:

| Layer | Paths |
| --- | --- |
| `core` | `core/`, `runs/`, `workflows/`, `workspaces/`, `workspace/`, `task-scope/`, `process-wait/`, `ci-wait/` (including progress and tool support), `autosave-*`, launch configuration and the migration engine in `home/` |
| `runner` | `runners/` (each runner's folder, since hearsay-tools/squawk#3960; [ADR 0067](../../docs/adr/0067-register-each-runner-as-one-definition.md)) |
| `shell` | `server/` except `server/runner-install-routes.ts`, CLI entry and dispatch, `home/entry.ts`, `home-migration.ts` and plugin entry points such as `plugin/index.ts` |
| `tooling` | `lint/` |
| `feature:<name>` | Bundled folders under `features/`, including the PR watcher, GitHub, webhooks, workers, conversations, Preview and Activity. The [roadmap inventory](2026-11-18-plugin-core-roadmap.md#feature-layers-outside-features) lists every feature path outside those folders. |

Agent accounts are core (owner decision, 2026-11-24). They were `feature:accounts` from
2026-11-18 (hearsay-tools/squawk#3865) until that decision. The account contract already lives
in the core: each runner's definition declares its `login` and `accounts` parts
(`core/runner-definition.ts`), and the run engine stores the chosen login on a step, passes it
back on Continue, pins it for a worker and keys usage-limit holds by it
(`workflows/execution-account.ts`). The six files that held the list of saved logins
(`core/agent-profiles.ts`, `workspace/agent-accounts.ts`, `workspace/agent-profiles.ts`, and in
`home/` `legacy-account-paths.ts`, `migration-account-source.ts` and `migration-accounts.ts`)
are back in the `core` layer, and their 10 baseline entries are gone. Two account
implementations cannot both resolve one stored login, so a plugin slot for accounts could have
only one implementer. The cuts of hearsay-tools/squawk#3865 stay.
hearsay-tools/squawk#3871 and hearsay-tools/squawk#3872 are closed as not planned.

## Evidence

Historical measurement on `main` at `7d49c0e5c`, using the map and scanner of that revision:

| Layer | Files |
| --- | --- |
| `core` | 283 |
| `runner` | 45 |
| `shell` | 68 |
| `tooling` | 34 |
| Features | 188, in 25 features |

| Imports from `core` into | Imports |
| --- | --- |
| `feature:workers` | 72 |
| `feature:skills` | 13 |
| `feature:forge` | 11 |
| `feature:preview` | 9 |
| `feature:autosave` | 6 |
| 7 other features | 20 |
| `runner`, outside `core/runner-factory.ts` | 15 |
| **All** | **146**, from 70 files, in 145 baseline entries |

The issue's draft measurement found 127 core-to-feature imports and 21 core-to-runner imports.
The original rule found more feature imports because it also read side-effect imports, `import()` types
and `import … = require()`. It found fewer runner imports because it excluded the runner factory
and split `ci-wait/` by file.

## Enforcement

`packages/cezar/src/lint/layer-import.ts` supplies the oxlint rule and the map checks.
`npm run lint` fails a missing layer, an invalid layer name, a stale or repeated map path,
or a tie between different layers. The [step 5 scan](2026-12-12-empty-layer-baseline.md#structural-check)
checks the complete map and the absence of both crossings and the old list.

Rules between features, rules for shell files and maps for `packages/web`,
`packages/contract` and `packages/api-client` are outside this layer rule. The separate
`cez/bundled-feature-import` rule also checks shell and shared testkit imports into
bundled folders.
