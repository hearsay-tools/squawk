# Plugin core roadmap
Status: active

The plan that makes Squawk a small core with every other feature built as a plugin.
[ADR 0065](../../docs/adr/0065-define-the-core-by-a-layer-map.md) and the
[core layer map spec](2026-11-16-core-layer-map.md) call it "the plugin plan". This file holds
the whole plan: the steps, their order, what is decided and what is still open. Each step has
its own issue and its own spec; this file links them and changes no code.

## Goal

Squawk keeps its job: it runs agent CLIs in worktrees and does not get a model loop of its own.
It takes the shape of pi, one of the agents it runs:

- **A small core.** The run engine and what every task needs, as the
  [layer map](../../packages/cezar/src/lint/layers.json) defines it.
- **One way to add code.** A feature registers what it brings: a runner, an agent tool, a wait
  kind, a CLI command, a listener on the run lifecycle.
- **A named lifecycle.** Typed events that a feature listens to, in place of imports from the
  run engine.
- **Packages.** One unit that holds extensions and workflows, found by folder with no setup.

The method is to open the seams that exist, one at a time. Most of them are already a table or
an interface in the source, and the set is closed there. No step is a rewrite.

## Rules for every step

1. **No plugin API without a first-party feature that moves onto it.** A register call arrives
   in the same change as the built-in feature that uses it.
2. **The three rules of ADR 0065 bind.** Built-in features use the same API as outside plugins.
   Zero config and no extra dependencies stay for core and built-in plugins, while anything that
   requires configuration or extra dependencies ships as an external plugin (ADR 0065 rule 2 as
   amended on 2026-12-03). The API promise starts when Squawk installs plugin packages from npm or
   git (ADR 0065 rule 3 as amended on 2026-11-24); until then the plugin API and runner kit are
   unstable.
3. **Each step shrinks a list.** A step's acceptance names the entries it removes from
   a shrink-only baseline. The layer list ended at step 5; do not recreate it.
4. **`main` stays usable after each slice**, at shipped defaults.
5. **Each step reports what Squeal selects.** A step that adds a port or moves a feature behind
   registration counts, before and after, the test files that Squeal selects for the files it
   moves, and records the commit SHA. Count with `squeal status <path> --wait 60000 --json` and
   read `.selection.testFiles | length` only when `.selection.complete` is `true`; otherwise ask
   again. `selection.reason` does not say whether the count is complete. A split that keeps every
   module behind one facade does not lower the count, and neither does a port that test fixtures
   still build in full. A port lowers it only when its consumers import its type and the fixtures
   build only the ports a test uses. Before a step sets a reduction target for a file, it measures
   the folder floor: the count for a file in the same folder that no shared testkit imports (for
   `features/`, `features/jobs/command.ts`). A target goes only on a file above that floor.

## Steps

| Step | What | State on 2026-12-15 |
| --- | --- | --- |
| 0 | Draw the line: define the core, add the layer map and `cez/layer-import` | Done: hearsay-tools/squawk#3706, ADR 0065 |
| 1 | Runners become definitions that register themselves | Done: epic hearsay-tools/squawk#3824, [spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-18-runner-definitions.md), [ADR 0067](../../docs/adr/0067-register-each-runner-as-one-definition.md) |
| 2 | A typed run lifecycle, and a narrower run store | Done: epic hearsay-tools/squawk#4007, [spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-21-run-lifecycle-and-store-ports.md), [ADR 0068](../../docs/adr/0068-publish-a-run-lifecycle-and-reach-the-run-store-through-ports.md) |
| 3 | Open the small tables: agent tools, wait kinds, step kinds, CLI commands | Done: epic hearsay-tools/squawk#4152, [spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-23-open-registries-and-tables.md), [ADR 0069](../../docs/adr/0069-adopt-register-then-seal-registries-for-extension-tables.md) |
| 4 | Loader and package format | Done (first version, host folder only): epic hearsay-tools/squawk#4188, [spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-24-plugin-loader-and-runner-kit.md), [ADR 0070](../../docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md); self-contained runner folders done (epic hearsay-tools/squawk#4232, [spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-25-self-contained-runner-folders.md), [ADR 0071](../../docs/adr/0071-keep-runner-folders-self-contained.md)); npm, git, folder and tarball installation with a trust step done (epic hearsay-tools/squawk#5661, [spec](2026-12-21-installable-plugins.md), [ADR 0087](../../docs/adr/0087-installable-plugins.md)); project plugins wait for a later epic |
| 5 | Move features out of the core, smallest first | Done. First epic: hearsay-tools/squawk#4309 ([spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-26-launch-slot-and-bundled-jobs.md), [ADR 0072](../../docs/adr/0072-add-a-launch-slot-and-load-bundled-feature-plugins.md)), launch slot and `jobs` as the first bundled feature plugin. Second epic done: hearsay-tools/squawk#4420 ([spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-28-server-slots-and-bundled-automations.md), [ADR 0073](../../docs/adr/0073-add-server-slots-and-load-automations-as-a-bundled-feature.md)), server slots and `automations` as the first bundled feature with typed routes. Third epic done: hearsay-tools/squawk#4425 ([spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-28-forge-plugin-seam.md), [ADR 0074](../../docs/adr/0074-put-the-git-forge-behind-the-plugin-api.md)), the forge registry and GitHub as a bundled forge plugin. Fourth epic done: hearsay-tools/squawk#4559 ([spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-30-task-file-store-and-bundled-webhooks-reports.md), [ADR 0075](../../docs/adr/0075-add-a-task-file-store-live-topics-and-bundled-reports-and-webhooks.md)), core task file store with kinds, `registerLiveTopic`, and `reports` and `webhooks` as bundled feature plugins. Final epic done: hearsay-tools/squawk#5014 ([spec](2026-12-12-empty-layer-baseline.md), [ADR 0079](../../docs/adr/0079-enforce-the-core-layer-without-exceptions.md)), no layer exceptions. After it: hearsay-tools/squawk#5737 ([spec](2026-12-22-webhooks-external-plugin.md), [ADR 0088](../../docs/adr/0088-unbundle-webhooks.md)), Webhooks as the first feature outside the package, installed from npm |
| 6 | Cockpit slots | Navigation and task lines as data (hearsay-tools/squawk#5382), [screen components](2026-12-15-plugin-screen-components.md) (hearsay-tools/squawk#5397), and [embedded cockpit places](2026-12-16-embedded-cockpit-places.md) for Reports and Automations (hearsay-tools/squawk#5450, [ADR 0084](../../docs/adr/0084-embedded-cockpit-places.md)) delivered. [Component places](2026-12-17-component-places.md) with Webhooks delivered (hearsay-tools/squawk#5499, [ADR 0085](../../docs/adr/0085-component-places.md)). Every kind of place exists. Activity, GitHub, Preview, and Workers remain; the moves wait for the four stations shell (hearsay-tools/squawk#5567). |

Steps 0 to 3 pay off with no outside plugin: the code is modular and every change is internal.
Step 4 is the first step that only an outside plugin needs.

One change ran beside the steps. Squawk dropped its own skill layer and uses each runner's
skills (epic hearsay-tools/squawk#3746,
[ADR 0066](../../docs/adr/0066-use-runner-native-skills.md)). A skill therefore belongs to the
runner, and the package format of step 4 does not hold skills.

Agent accounts are core (owner decision, 2026-11-24). hearsay-tools/squawk#3874 had marked them
as a feature layer; the [core layer map spec](2026-11-16-core-layer-map.md) records why that
changed. The account contract lives in each runner's definition and in the run engine, so a
runner that loads as a plugin gets account support with no accounts plugin.
hearsay-tools/squawk#3871 and hearsay-tools/squawk#3872 are closed as not planned.

The store for the files of a task is core (owner decision, 2026-11-30). Workers read published
artifacts directly, so the artifact store cannot be a feature that is absent. The owner set its
shape: one general store for the files of a task, with a kind for each file (published by the
agent today; later a file the user attaches or a file a tool generates), not a store tied to
today's artifacts. The reports index is the feature. Epic hearsay-tools/squawk#4559 builds it.

Autosave is core (owner decision, 2026-12-06). It commits a task's unsaved work to the task
branch at the end of a turn, when the task finishes and before a draft PR is pushed, and an
install without it can lose work. A hook that lets a plugin act when a turn ends is a later
option, added when a second feature needs it. Agent config is split (owner decision,
2026-12-06): the model settings and the seed that every launch reads are core, and the service
behind Settings → Agent config stays a feature. Epic hearsay-tools/squawk#5014 delivered both.

Remote execution is on the roadmap (owner decision, 2026-11-27): the agent of a task runs on
another host than the cockpit. It is a track beside the steps, not a numbered step.
[Track: remote execution](#track-remote-execution) describes it.

### Step 1: runner definitions

One definition for each runner holds what the per-runner tables hold now. A registry replaces
the `switch` in `core/runner-factory.ts`, and the built-in runners register through the same
call. The contract and the cockpit read the registry. A fixture runner proves that a new runner
needs no edit outside its own files. The [spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-18-runner-definitions.md) records the
owner's decisions and the slices that did the work;
[ADR 0067](../../docs/adr/0067-register-each-runner-as-one-definition.md) records the result.

Done on 2026-11-20. A built-in runner is its folder `runners/<id>/`, its scripts in
`packages/cezar/scripts/`, one line in `runners/built-in.ts` and its id in `runners/ids.ts`. `layer-import.baseline.json` holds no
`runner` entry and `runner-roster-literal.baseline.json` holds no entry.

### Step 2: typed lifecycle and store ports

- Name the events that a first-party listener uses: run created, run updated, status changed,
  run deleted, the per-run event stream and store closed. Step, turn and wait events wait for a
  listener (spec decision 1). Listeners only observe; they cannot change a run.
- Move the current listeners on `RunStore` onto the typed events. Webhooks go first.
- Add a hook that can change an outcome only when a first-party feature needs one. Run removal
  is the one such need: three removal slots.
- Give the run store a few named ports (read runs, write runs, event log, worker results,
  retention) and move one topic at a time out of the `RunStore` class behind its port. The
  split of `workflows/run.ts` under
  [ADR 0053](../../docs/adr/0053-keep-runmanager-a-facade-over-run-modules.md) is the model.

Both halves belong to one step, because the typed events replace the emitter on `RunStore` and
so touch the same code as the ports. The store stays one store in one SQLite file. It is not a
plugin.

The epic names the first-party need for a hook that is more than an observer: `runs/` imports
feature code to decide whether a run may be deleted and to clean up after it. The
[spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-21-run-lifecycle-and-store-ports.md) records the owner's decisions of 2026-11-21:
six lifecycle events, each with a first-party listener; three removal slots (a deletion gate, a
reclaim preparation and a removal cleanup) in place of those imports; and topic objects behind
named ports, until `runs/store.ts` is 1,000 lines or fewer.

Done on 2026-11-22.
[ADR 0068](../../docs/adr/0068-publish-a-run-lifecycle-and-reach-the-run-store-through-ports.md)
records the result. `RunStore` extends no `EventEmitter`, and every former listener subscribes to
`store.lifecycle`. Each removal asks the slots it needs: a history deletion the gates and the
cleanups, a reclaim the gates and the preparation, a scratch removal the gates. Callers take ports from `runs/ports.ts`, and
13 topic modules are store fields. `runs/store.ts` is 990 lines with no
`file-length.baseline.json` entry, and `layer-import.baseline.json` holds no `runs/` entry. As rule 5 predicts,
Squeal still selects about 889 test files for `runs/store.ts`, because most tests build the
store through testkits.

### Step 3: open the small tables

Epic hearsay-tools/squawk#4152 ([spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-23-open-registries-and-tables.md), [ADR 0069](../../docs/adr/0069-adopt-register-then-seal-registries-for-extension-tables.md)).

Slice 0 adopts one two-phase lifecycle rule (**register, then seal, then read**) in `core/registry.ts` and migrates the three existing process-wide registries (`core/runner-registry.ts`, `runs/removal-slots.ts`, and `runs/worker-executions-registry.ts`) onto it before step 3 opens the four new tables (owner decision, 2026-11-23).

Agent tools (`TOOLS_BY_NAME`), wait kinds (`WAIT_KINDS`,
[ADR 0061](../../docs/adr/0061-one-wait-engine-executes-wait-kind-rows.md)), workflow step
kinds and CLI commands each get a register call, one at a time, each with a first-party user.
Each closed union in the contract gets one open member for plugins, with a payload that the
plugin validates. Lint rules that hold a list of names read the table.

The owner's layer calls in the core layer map spec say which rows ship with the core: the wait
kinds `human`, `timer` and `process`, and the tools `cezar_ask`, `cezar_done` and `cezar_wait`.

Done on 2026-11-23.
[ADR 0069](../../docs/adr/0069-adopt-register-then-seal-registries-for-extension-tables.md)
records the result. All seven process-wide registries (`core/runner-registry.ts`,
`runs/removal-slots.ts`, `runs/worker-executions-registry.ts`, `ci-wait/tool-registry.ts`,
`workflows/run/wait-kind-registry.ts`, `workflows/step-kind-registry.ts`, and
`core/cli-registry.ts`) use `core/registry.ts` and fail closed when read unsealed. Four fixture
tests (`ci-wait/fixture-tool.test.ts`, `workflows/run/fixture-wait.test.ts`,
`workflows/plugin-step.test.ts`, and `core/cli-registry.test.ts`) prove each open table accepts a
custom extension with zero edits to core files. `layer-import.baseline.json` shrank from 102
entries to 93 (all seven required target entries plus two adjacent entries removed), and
`owner-reader-rules.ts` and `test-enum-literal.ts` read plain data modules
(`workflows/wait-kind-ids.ts`, `workflows/step-kind-ids.ts`).

### Step 4: loader and package format

A file exports one function that receives the API object. Squawk finds it by folder, in the
project and in the user's home. A package holds extensions and workflows. A project's plugins
load only after a person trusts the project. The API is a promise since Squawk installs
packages from npm and git ([ADR 0087](../../docs/adr/0087-installable-plugins.md)), so the API
stays small.

The first version (epic hearsay-tools/squawk#4188,
[spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-24-plugin-loader-and-runner-kit.md)) is narrower. It loads plugins from one
host folder, `<config>/plugins/`, and adds a runner kit: one public entry
(`@hearsay-tools/squawk/plugin`) with what a runner needs from the core. Every built-in runner
moves onto the kit, because a fixture alone does not show what a real runner needs (step 1 showed
that). The trust decision and the install commands followed in epic hearsay-tools/squawk#5661. Plugins
that belong to one project and workflows inside a package wait for a later epic. On 2026-11-24 the owner decided to defer the API stability promise
of ADR 0065 rule 3 until Squawk installs packages from npm or git, to run host-folder plugins
in-process with Squawk's permissions, to resolve `@hearsay-tools/squawk/plugin` via `registerHooks`,
to allow plugin CLI commands while keeping cold commands and `hsq --help` cold, to roll back and
skip failing or conflicting plugins, and to run the live acceptance check with `pi`.

Preconditions from step 1 ([runner definitions](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-18-runner-definitions.md)):

- **Register before config.** The stored-config decoders drop a runner id that no runner
  registered, on the next write: the workspace `agentDefaults.runner`, `disabledProviders` and
  the agent-account rows. The loader must register every runner before any config read or write,
  or the decoders must keep unknown ids. Otherwise a runner that failed to load loses its stored
  settings: a one-way door.
- **One runner list.** Folder discovery is expected to replace both `runners/built-in.ts` and
  `runners/ids.ts`.
- **Measure with the static closure.** Test-selection counts (rule 5) use Squeal's static
  closure until Squeal prunes stale observed paths.

Done on 2026-11-25.
[ADR 0070](../../docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md) records the
result. `boot.ts` is the only production module that seals a registry. The six built-in runners
load as bundled plugins through the same loader and `SquawkPluginApi` as a plugin in
`<config>/plugins/`, `runners/built-in.ts` and `runners/ids.ts` are gone, and every runner folder
reads core code only through `@hearsay-tools/squawk/plugin`: `runner-core-import.baseline.json`
holds 0 entries. A plain-JS runner in a folder outside the repository runs a task to the review
gate in a test, and the built `pi` runner loaded from `<config>/plugins/` completed a task on the
real `pi` CLI. Stored runner settings survive a start where their runner did not load.
`layer-import.baseline.json` holds 83 entries, as at the start of the step. The step moves no
feature behind a port, so it lowers no count. Squeal selects slightly more test files than before: 1,177 for
`core/registry.ts` (1,152 before) and 1,288 for `core/runner-registry.ts` (1,266 before),
because the new loader and plugin tests reach both; the spec's implementation record has the
full counts.

Between step 4 and step 5, epic hearsay-tools/squawk#4232 made every bundled runner load unchanged
from a folder outside the product. Done on 2026-11-26
([spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-25-self-contained-runner-folders.md),
[ADR 0071](../../docs/adr/0071-keep-runner-folders-self-contained.md)). All six bundled runners
stay bundled, import `z` from `@hearsay-tools/squawk/plugin`, resolve native mocks via
`nativeMockPath`, keep their product `.mjs` assets inside their own folders (copied by
`copy-runner-assets.mjs` and checked by `check:pack`), and find Squawk's tool client through
`HSQ_TOOL_CLIENT`. All six `runner-folder-escape` baselines are empty (`[]`),
`test/e2e/runner-copy-out.test.ts` passes for all six runners with no expected failure and no
`node_modules` ancestor, and all six runners (`claude`, `codex`, `antigravity`, `pi`, `omp` and
`opencode`) completed live runs from `<config>/plugins/` on their real CLIs.

### Step 5: move features out

**Done.** The core imports no feature or runner. Built-in plugins register their own
contributions. Step 5 moved the features that the core depended on, not every file with a
feature label. The [task supervision track](#track-task-supervision) split the deepest one
into core primitives and two thin features.

Each epic below records its own starting conditions and results.

The first slice added a launch slot: a registration through which a feature adds environment
variables or prompt text to an agent launch. `workflows/run/launch-context.ts` and
`workflows/run/session-events.ts` imported automations, webhooks, artifacts and jobs code for
that purpose. A plugin that sets a provider base URL would need the same slot.

The first epic (hearsay-tools/squawk#4309) adds that slot and loads jobs through the plugin
loader, as bundled runners load. A measurement at `265976e09` on 2026-11-26 chose jobs: it has
457 lines, no HTTP route and no cockpit view. The epic proposes that it needs the launch slot
and no other new registration; its spec confirms that.

The epic's proof has two parts. First, `layer-import.baseline.json` goes from 83 entries to 76.
The launch slot removes six: four in `launch-context.ts` (one artifacts module, two automations
modules, one webhooks module) and two in `session-events.ts` (one artifacts module, one jobs
module). The jobs move removes the seventh: `workflows/run/run-settlement.ts` imports
`jobs/job.ts`. Second, no file outside the jobs folder imports it. The baseline cannot show
that, because `cez/layer-import` checks core files only and a `shell` file may import a
feature.

Done on 2026-11-26 (first epic, hearsay-tools/squawk#4309).
[ADR 0072](../../docs/adr/0072-add-a-launch-slot-and-load-bundled-feature-plugins.md) records the
result (and amends
[ADR 0070 section 6](../../docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md#6-help-loads-commands-version-and-cold-commands-stay-cold)
so `hsq --help` boots runtime and lists bundled feature and host plugin commands).
`SquawkPluginApi.registerLaunchPart` opens the ninth register-then-seal registry
(`core/launch-registry.ts`), `plugin/bundled-features.ts` discovers bundled features under
`features/<id>/`, and `jobs` lives in `features/jobs/` registering its command (`job`), deletion
gate (`jobsDeletionGate`), and launch part (`jobs`, order `40`) solely through the plugin API.
`layer-import.baseline.json` holds 76 entries (down from 83), and `cez/bundled-feature-import`
passes with zero baseline entries. `workflows/absent-jobs-feature.test.ts` proves booting with an
empty `bundledFeaturesDir` omits `jobs` from `hsq plugins`, rejects `hsq job`, omits job text from
`cezar_wait` metadata, and completes a task with no job launch prompt; a live task on the real
`claude` CLI (`haiku`) started a `live-proof` job via `hsq job start` that outlived the agent
session and exited `0` (details in the
[spec's implementation record](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-26-launch-slot-and-bundled-jobs.md#implementation-record)).
Squeal rule-5 selection counts on `main` at `53c272074` (`complete: true`): `core/registry.ts`
selects 1,191 test files (1,187 at baseline `a1bfe21d2`, +4 from new tests) and
`core/launch-registry.ts` selects 672 test files.

The other three features that use the launch slot each have a server part. Webhooks is tied
to task start and to the project settings routes. Artifacts has routes, a WebSocket topic and
an index that starts with the server. Automations has routes, a scheduler and a store for each
project, and it starts tasks.

The second epic (hearsay-tools/squawk#4420, filed on 2026-11-27) adds the server slots and moves
automations: HTTP routes that the cockpit's typed client covers, server start and stop, and
state for each project. Automations is first because its cockpit page already hides when the
feature is off. A measurement at `259ec2f8c` found 11 production files outside
`automations/` that import it; the epic's proof is that none is left.

The epic builds on the MCP work. `features/mcp/` is the second bundled feature
(hearsay-tools/squawk#4401). hearsay-tools/squawk#4402 added the first HTTP route registration
to the plugin API (`registerHttpRoute`): one handler on one path, outside the typed client. The
typed client is computed from a static chain of routes in `server/server.ts`, so the epic's
spec decides how the client keeps a bundled feature's routes. The epic extends that
registration and adds no second route registry.

Done on 2026-11-28 (second epic, hearsay-tools/squawk#4420).
[ADR 0073](../../docs/adr/0073-add-server-slots-and-load-automations-as-a-bundled-feature.md)
records the result. `registerHttpRoute` (`core/http-route-registry.ts`) serves both single-path
handlers (`mcp`) and project/workspace Hono route bundles (`automations`, `automation-checks`);
`packages/api-client/src/automations-routes.ts` declares `AutomationsAppType` composed into
`packages/web` (`createSquawkClient<AppType | AutomationsAppType>()`) with bidirectional
compile-time `WireExact` parity; `registerServerHook` (`core/server-hook-registry.ts`) and
`registerCapability` (`core/capability-registry.ts`) open the tenth and eleventh register-then-seal
registries; `PluginToolServicesSlot` replaces `AutomationToolsSlot`; `WorkspaceEventBus` opens
event names; and `packages/cezar/src/features/automations/` loads as a bundled feature registering
all six contribution kinds solely through `SquawkPluginApi` with zero outside non-test imports
(`cez/bundled-feature-import`, zero baseline).

Squeal rule-5 selection counts on `main` (`squeal status <path> --json`, all `complete: true`):

| File | Baseline (`b91e54a43`) | After S4 (`e3ecda8da`) | Delta |
| --- | --- | --- | --- |
| `packages/cezar/src/server/server.ts` | 265 | 267 | +2 (new slot tests) |
| `packages/cezar/src/core/registry.ts` | 1,204 | 1,211 | +7 (new registry/slot tests) |
| `packages/cezar/src/core/http-route-registry.ts` | 292 | 295 | +3 (new bundle/hook tests) |
| `packages/cezar/src/server/project-context.ts` | 280 | 282 | +2 (new hook tests) |
| `packages/cezar/src/server/start-server.ts` | 143 | 143 | 0 |
| `packages/cezar/src/core/server-hook-registry.ts` | — | 642 | new (empty-sealed in `core-registries.testkit.ts`) |
| `packages/cezar/src/core/capability-registry.ts` | — | 642 | new (empty-sealed in `core-registries.testkit.ts`) |
| `packages/cezar/src/features/automations/index.ts` | — | 141 | new (isolated behind leaf modules & plugin loader) |

The third epic (hearsay-tools/squawk#4425, filed on 2026-11-27) puts the git forge behind the
plugin API ([spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-28-forge-plugin-seam.md)). `core/forge-registry.ts` and
`registerForge` let a host plugin add a forge for a custom host, Squawk keeps autosave and
`git push` and calls the matched forge to create the PR, and PR waits resolve through the
matched forge. GitHub moves to `features/github/`. A measurement at `e1de2a71d` found 21
production files outside `server/forge/` that import it and 6 `feature:forge` entries in
`layer-import.baseline.json`; the epic's proof is that no outside file imports the GitHub
folder and the baseline holds 70 entries.

Done on 2026-11-29 (third epic, hearsay-tools/squawk#4425).
[ADR 0074](../../docs/adr/0074-put-the-git-forge-behind-the-plugin-api.md) records the result.
`registerForge` opens the twelfth register-then-seal registry (`core/forge-registry.ts`). A forge
definition has a required part (match a remote, parse and build PR URLs, read a PR, look up
merged PRs, and a project client that creates a PR and reads its comments) and optional members
for everything else. Draft PR, PR records, PR waits and archive-on-merge reach the forge through
it. GitHub lives in `features/github/` and registers through `registerForge` only, with zero
outside non-test imports (`cez/bundled-feature-import`, zero baseline), and
`layer-import.baseline.json` holds 70 entries (down from 76).
`plugin/external-forge-plugin.test.ts` loads a plain-JS forge plugin from `<config>/plugins/` that
serves a custom host with `/pulls/N` URLs: it opens a draft PR, reads the PR state and comments,
resolves a `cezar_wait` merge wait as `merged`, refuses a checks wait with `unsupported_host`, and
archives the task family on merge. `workflows/absent-github-feature.test.ts` boots without
`features/github/`.
A live task on `github.com` opened draft PR hearsay-tools/squawk#4500 through the Draft PR
route, registered a `cezar_wait` checks wait on it, and archive-on-merge archived a task that
declared a merged PR (the [spec's implementation record](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-28-forge-plugin-seam.md#implementation-record)).

Squeal rule-5 selection counts (`squeal status <path> --json`, all `result: "pass"`,
`complete: true`, no `selection.reason`; each count includes 101 browser spec files). The
baseline counts were read with `selection.reason: "not-current"` and without a check of
`selection.complete`, so they may be lower bounds; the after counts had `complete: true`:

| File (path at `e1de2a71d` → path now) | Baseline (`e1de2a71d`) | After (`edab9e869`) | Delta |
| --- | --- | --- | --- |
| `server/forge/index.ts` → `core/forge-registry.ts`, `server/project-forge.ts`, `features/github/index.ts` | 391 | 1,074 / 742 / 708 | split into three files |
| `server/forge/github.ts` → `features/github/github.ts` | 404 | 721 | +317 |
| `server/forge/types.ts` → `features/github/types.ts` | 119 | 115 | −4 |
| `ci-wait/supervisor.ts` | 213 | 218 | +5 (new tests) |
| `ci-wait/github.ts` → `features/github/ci-wait/github.ts` | 468 | 733 | +265 |
| `ci-wait/pr-wait-kind.ts` | 711 | 717 | +6 (new tests) |
| `runs/pull-requests.ts` | 907 | 910 | +3 (new tests) |
| `merge-observations.ts` → `features/github/merge-observations.ts` | 468 | 734 | +266 |
| `server/github-routes.ts` | 256 | 261 | +5 (new tests) |

The GitHub files rose because `built-in-wait-kinds.testkit.ts` imports
`built-in-forges.testkit.ts`, which registers the GitHub forge, and 39 shared testkits import one
of the two. The move took the GitHub code out of the core's imports, but not out of the shared
test setup.

Follow-up hearsay-tools/squawk#4501 removed that import from `built-in-wait-kinds.testkit.ts`,
moved the GitHub testkits (`built-in-forges.testkit.ts` and `githubProjectForge` from
`server/forge-fixture.testkit.ts`) into `features/github/`, injected `GithubCiClient` into the
shared CI-wait parity testkits from their test files, and extended `cez/bundled-feature-import`
to forbid shared testkits (`*.testkit.*`) outside `features/<id>/` from importing into a bundled
feature (with a shrink-only testkit baseline holding pre-existing non-GitHub entries and zero
`features/github/` entries). Squeal rule-5 selection counts after hearsay-tools/squawk#4501
(`squeal status <path> --json`, all `complete: true`; each count includes 101 browser spec files):

| File | Baseline (`e1de2a71d`) | After S6 (`edab9e869`) | After hearsay-tools/squawk#4501 | Delta vs `edab9e869` |
| --- | --- | --- | --- | --- |
| `features/github/index.ts` | 391 (`server/forge/index.ts`) | 708 | 163 | −545 |
| `features/github/github.ts` | 404 (`server/forge/github.ts`) | 721 | 176 | −545 |
| `features/github/ci-wait/github.ts` | 468 (`ci-wait/github.ts`) | 733 | 190 | −543 |
| `features/github/merge-observations.ts` | 468 (`merge-observations.ts`) | 734 | 191 | −543 |

Follow-up hearsay-tools/squawk#4505 did the same for jobs, MCP and automations. The shared
`built-in-launch-parts`, `built-in-run-slots`, `cli-boot` and `ci-wait/tools` testkits now
register only core parts. The automations-only testkits (`built-in-capabilities`,
`built-in-server-hooks`, `built-in-http-routes`, `workflows/automation-tools-parity`) moved into
`features/automations/`. A test that needs a feature imports that feature's testkit
(`features/jobs/jobs.testkit.ts`, `features/mcp/cli-command.testkit.ts`,
`features/automations/*.testkit.ts`) before the shared testkit that seals the registry. At that step, runtime tests also had to pre-register features before sealing. `task-cli/cockpit.testkit.ts` takes its boot project state from the test, and
`cez/bundled-feature-import` has no baseline. Squeal rule-5 selection counts
(`squeal status <path> --json`, all `complete: true`; each count includes 101 browser spec files):

| File | Before (`2bd9414b5`, from the issue) | After hearsay-tools/squawk#4505 | Delta |
| --- | --- | --- | --- |
| `features/jobs/index.ts` | 482 | 150 | −332 |
| `features/jobs/job.ts` | 478 | 145 | −333 |
| `features/mcp/index.ts` | 172 | 146 | −26 |
| `features/automations/index.ts` | 144 (146 at `bb778bbac`) | 146 | +2 (0 vs `bb778bbac`) |
| `features/automations/store.ts` | 168 (170 at `bb778bbac`) | 158 | −10 |

These counts now sit at a floor. Every test that reaches `plugin/bundled-features.ts` (the
runtime boot) selects every file under `features/`, because the boot loads the feature folders
from disk. A feature file that no testkit imports shows that floor: `features/jobs/command.ts`
145, `features/automations/coordinator.ts` 142, `features/mcp/tools.ts` 132. No shared testkit
imported `features/automations/index.ts` before this change, so its count did not drop. A lower
count needs fewer tests that boot the full runtime.

Follow-up hearsay-tools/squawk#4515 separates command boot from feature discovery. The
`core-boot.testkit.ts` fixture returns no feature folders. Dispatch still decides whether to
load runners and seal the registries. A test of the shipped command list lets `bootRuntime()`
register the features before it seals the table.

Runtime boot inventory (`packages/cezar/src/`, omit `.test.ts`):

| Suites | What the boot checks |
| --- | --- |
| `cli-dispatch`, `home/fresh-entry`, `project-migration/recovery`, `server/project-migration-fence`, `index-run-slots` | No bundled feature needed for dispatch, home preparation, migration or process services. Only the worker rows register the worker command to check its runtime predicate. The fence suite tests automation, preview and activity separately. |
| `server-install/cli`, `home/runtime-cli`, `core/product-env-cli`, `index-project-paths` | No features for install records and refusals, Home setup, unknown commands or project initialization. The first three use the CLI entry point. The last calls the init wrapper. |
| `core/cli-registry`, `plugin/external-runner-plugin` | Custom command and host runner respectively. No feature discovery for the in-process boot. |
| `index-runners` | No features for account migration. Help still loads the shipped jobs command alongside a host command. |
| `home/entry-points`, `task-home-reads` | Real message, worker and automation commands, plus job in the first suite. Both use full boot. |
| `boot`, `cli-dispatch-plugins`, `plugin/loader` | Shipped registrations, commands and plugin report. Full boot alongside cold, empty and fixture cases. |
| `server/card-changed`, `server/cockpit-items`, `server/cockpit-task-tabs`, `server/plugin-http-routes`, `plugin/external-execution-plugin` | Pull-request cards, automation and other cockpit contributions, Reports tabs, automation routes and preview execution respectively. |
| `features/{hosts,mcp}/absent-*-feature`, `workflows/absent-reports-and-webhooks`, `workflows/core-launch-autosave` | Presence and absence of hosts, MCP, Reports/webhooks and activity/preview respectively. Other absence suites already select empty or fixture folders. |

Squeal `0.2.0-beta.262`, `squeal status <path> --json`, `.selection.complete: true` for
all three paths. Each checkout started with a fresh store and the same 2,648 test files.
Run the five suites in the first row together with `squeal status --wait 120000 <tests>`,
then count `.selection.testFiles`. All five passed on both commits. None of the five remains
in any selection. Jobs and MCP also lose two static testkit imports from the home suites.

| File | After hearsay-tools/squawk#4514 | Base `c34efcff1` | Change `6fcb21c1e` | Change vs base |
| --- | ---: | ---: | ---: | ---: |
| `features/jobs/index.ts` | 150 | 98 | 91 | −7 |
| `features/mcp/index.ts` | 146 | 95 | 88 | −7 |
| `features/automations/index.ts` | 146 | 99 | 94 | −5 |

Only compare the last two measurements to attribute the reduction. They include 65, 65 and
71 browser files respectively, not the earlier 101. Recorded reads depend on what ran together:
adding `index-runners`, `home/entry-points` and `task-home-reads` to the same batch gave
99, 96 and 102 on **both** commits. The shared store with prior runtime reads reported 417,
417 and 423 on the change. These are selection counts, not a full-suite timing result.

The fourth epic (hearsay-tools/squawk#4559, filed on 2026-11-30) moves webhooks and the reports
index. A measurement at `9f01865f4` found no core file that imports either one: 9 production
files import the webhooks code (`runs/webhook.ts` and `webhooks/`), and 4 import the reports
index. Webhooks uses registrations that exist: the run lifecycle, routes, a server hook, a CLI
command and a launch part. The reports index needs one new registration, a live topic. The
artifact store does not move to a feature folder: `delegation/results.ts` reads it for worker
collect, and one feature folder may not import another. It becomes the core task file store
described above. Two stores for task files exist at that commit with no shared code: published
artifacts (`artifacts/store.ts`, folder `runs/<run id>-artifacts`) and user attachments
(`workflows/attachment-path.ts`, folder `runs/<run id>-images`). The epic's spec decides
whether attachments move onto the store in that epic.

This epic removes no entry from `layer-import.baseline.json`. By the layer of each entry's
target, the 17 non-worker entries belong to preview (5), autosave (4), activity (2), agent
config (2), runner install (2) and server install (2).

Done on 2026-11-30 (fourth epic, hearsay-tools/squawk#4559).
[ADR 0075](../../docs/adr/0075-add-a-task-file-store-live-topics-and-bundled-reports-and-webhooks.md)
records the result. `src/task-files/` (`store.ts`, `kind.ts`, `artifact-kind.ts`, `removal-slot.ts`)
puts one kind-parameterized core store in place with published artifacts as its first kind, zero
artifact rules in `store.ts`, and `task-files/fixture-kind.test.ts` proving a second kind needs no
store edit (user attachments follow in hearsay-tools/squawk#4572). `registerLiveTopic`
(`core/live-topic-registry.ts`, `server/plugin-live-topics.ts`) opens project-scoped WebSocket
topics for plugins, and `registerServerHook` gains `cockpitOrigin`, `onProjectStoreOpened`, and
`context.projects.resolveId`/`registryEntry`. `features/reports/` (`feature:reports`;
`feature:artifacts` removed from `layers.json`) and `features/webhooks/` (`feature:webhooks`) load
as bundled feature plugins registering solely through `SquawkPluginApi` with typed client parity
(`ReportsAppType`, `WebhooksAppType`) and zero outside non-test or shared-testkit imports
(`cez/bundled-feature-import`, zero baseline). `packages/web/src/lib/capabilities.ts` gates Reports
and webhook surfaces on `capabilities.reports` and `capabilities.webhooks`;
`workflows/absent-reports-webhooks-features.test.ts` and `packages/web/e2e/reports-webhooks-absent.e2e.ts`
prove absent-folder boot; and an isolated live run on a real `claude` CLI delivered
`task.subscribed` and `task.status` to a local receiver and indexed the published HTML report in
Reports (the [spec's implementation record](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-30-task-file-store-and-bundled-webhooks-reports.md#implementation-record)).

Squeal rule-5 selection counts (`squeal status <path> --json`, stdout `.selection.testFiles | length`
and `.selection.complete`):

| File (baseline `ddeb7c2af` → `main` `d331164ce`) | Before (`ddeb7c2af`) | `complete` | After (`d331164ce`) | `complete` | Delta |
| --- | --- | --- | --- | --- | --- |
| `packages/cezar/src/artifacts/store.ts` → `packages/cezar/src/task-files/store.ts` | 778 | `true` | 772 | `true` | −6 |
| `packages/cezar/src/artifacts/reports-index.ts` → `packages/cezar/src/features/reports/reports-index.ts` | 292 | `true` | 144 | `true` | −148 |
| `packages/cezar/src/runs/webhook.ts` → `packages/cezar/src/features/webhooks/webhook.ts` | 282 | `true` | 146 | `true` | −136 |
| `packages/cezar/src/webhooks/cli.ts` → `packages/cezar/src/features/webhooks/cli.ts` | 183 | `true` | 130 | `true` | −53 |
| `packages/cezar/src/server/server.ts` | 278 | `true` | 279 | `true` | +1 |
| `packages/cezar/src/server/project-context.ts` | 293 | `true` | 295 | `true` | +2 |
| `packages/cezar/src/server/start-server.ts` | 147 | `true` | 148 | `true` | +1 |
| `packages/cezar/src/core/server-hook-registry.ts` | 655 | `true` | 660 | `true` | +5 |
| `packages/cezar/src/features/automations/index.ts` (floor of a feature folder) | 149 | `true` | 153 | `true` | +4 |

#### Final epic: no exceptions

The first list held 145 file pairs on 2026-11-16. At `6fdd5bd20` on 2026-12-06,
17 remained. [ADR 0079](../../docs/adr/0079-enforce-the-core-layer-without-exceptions.md)
records all six decisions in hearsay-tools/squawk#5014:

| Slice | Result | Remaining pairs |
| --- | --- | ---: |
| S1 · hearsay-tools/squawk#5324 | Preview registers tools, launch, transport and cleanup. It is on by default and can be absent. | 12 |
| S2 · hearsay-tools/squawk#5334 | Activity reads store events. Tasks finish with both feature folders absent. | 10 |
| S3 · hearsay-tools/squawk#5335 | Autosave and launch configuration are core. The Settings editor stays optional. | 4 |
| S4 · hearsay-tools/squawk#5336 | The shell supplies runner and server install operations to home migration. | 0 |
| S5 · hearsay-tools/squawk#5316 | `cez/layer-import` rejects every crossing, including type imports. The [scan](2026-12-12-empty-layer-baseline.md#structural-check) checks the map and both plugin boundaries. | List deleted |

#### Feature layers outside `features/`

The [map](../../packages/cezar/src/lint/layers.json) still places these files outside
bundled folders. A later move needs a reason. Paths start at `packages/cezar/src/`.

| Feature layer (after `feature:`) | Outside paths |
| --- | --- |
| `agent-config` | `agent-config/` except the six core paths in [ADR 0079](../../docs/adr/0079-enforce-the-core-layer-without-exceptions.md) |
| `archive-on-merge` | `archive-on-merge-setting.ts` |
| `discovery` | `discovery/` |
| `hosts` (partial) | `host-server-store.ts` |
| `install-as-command` | `install-as-command.ts` |
| `mcp` (partial) | `mcp-tokens.ts` |
| `migration` | `project-migration/` |
| `open-url` | `open-url.ts` |
| `pack-check` | `pack-check.ts` |
| `planner` | `planner.ts` |
| `release` | `release/` |
| `remote-settings` | `remote-settings.ts`, `remote-settings-cli.ts` |
| `runner-install` | `managed-install/`, `server/runner-install-routes.ts` |
| `server-install` | `server-install/` |
| `skills` | `skills*` |
| `task-cli` | `task-cli/` |
| `update-check` | `update-check.ts` |

#### Squeal selections for the final epic

The [original reference](2026-12-12-empty-layer-baseline.md#evidence) is `9ddcaf454`.
Each table instead compares the measured commits of that slice. `squeal status --json <paths>`
reported `selection.complete: true`; counts are `selection.paths[].selects`, **not** tests
run or passed. Paths start at `packages/cezar/src/` unless marked otherwise. “Same” means
no path change. A split compares each destination separately with its source. New files
without a predecessor have no delta. Counts overlap; do not add them.

Δ is after minus before, including changes to test coverage. The last column shows the
same destination at `688a74690`, the last implementation commit (S4, 130 browser files).
It is not a second estimate of the effect of the move. S5 changes lint and documentation
only; its PR records the final head check.

<details><summary>S1 · Preview · c8fc15871 → 41923cc7f</summary>

Both selections included 129 browser files. The host helpers compare with the former
host, including new ownership logic. The launch part takes over the CDP grant from
`agent-address.ts`. The plugin entry, lifecycle, runtime and extra fixture modules are
new. The new parity fixture supplies Preview to the shared cells in
`core/harness-parity-session.cells.testkit.ts`; it did not replace that file.

| Source | Destination | Before | After | Δ | At S4 |
| --- | --- | ---: | ---: | ---: | ---: |
| `preview/agent-address.ts` | `features/preview/agent-address.ts` | 700 | 186 | -514 | 187 |
| `preview/agent-marker.ts` | `features/preview/agent-marker.ts` | 360 | 207 | -153 | 208 |
| `preview/agent-tools.ts` | `features/preview/agent-tools.ts` | 394 | 194 | -200 | 195 |
| `preview/browser-launch.ts` | `features/preview/browser-launch.ts` | 189 | 207 | +18 | 208 |
| `preview/cdp-proxy.ts` | `features/preview/cdp-proxy.ts` | 189 | 207 | +18 | 208 |
| `preview/cdp.ts` | `features/preview/cdp.ts` | 368 | 213 | -155 | 214 |
| `preview/chromium-launch-progress.ts` | `features/preview/chromium-launch-progress.ts` | 363 | 213 | -150 | 214 |
| `preview/chromium.ts` | `features/preview/chromium.ts` | 368 | 213 | -155 | 214 |
| `preview/density.ts` | `features/preview/density.ts` | 191 | 209 | +18 | 210 |
| `preview/dev-server.ts` | `features/preview/dev-server.ts` | 363 | 208 | -155 | 209 |
| `preview/host.testkit.ts` | `features/preview/host.testkit.ts` | 162 | 160 | -2 | 161 |
| `preview/host.ts` | `features/preview/host.ts` | 190 | 206 | +16 | 207 |
| `preview/preview.testkit.ts` | `features/preview/preview.testkit.ts` | 169 | 166 | -3 | 167 |
| `preview/registration.ts` | `features/preview/registration.ts` | 702 | 207 | -495 | 208 |
| `preview/run-tools.ts` | `features/preview/run-tools.ts` | 575 | 194 | -381 | 195 |
| `preview/session.ts` | `features/preview/session.ts` | 192 | 208 | +16 | 209 |
| `preview/tool-catalog.ts` | `features/preview/tool-catalog.ts` | 394 | 194 | -200 | 195 |
| `preview/tool-client.ts` | `features/preview/tool-client.ts` | 394 | 194 | -200 | 195 |
| `preview/tool-env.ts` | `features/preview/tool-env.ts` | 699 | 195 | -504 | 196 |
| `preview/tool-errors.ts` | `features/preview/tool-errors.ts` | 698 | 208 | -490 | 209 |
| `preview/tool-session.ts` | `features/preview/tool-session.ts` | 687 | 194 | -493 | 195 |
| `preview/tools.ts` | `features/preview/tools.ts` | 394 | 194 | -200 | 195 |
| `preview/url.ts` | `features/preview/url.ts` | 193 | 209 | +16 | 210 |
| `server/preview-socket.ts` | `features/preview/preview-socket.ts` | 191 | 179 | -12 | 180 |
| `server/preview-cdp-socket.ts` | `features/preview/preview-cdp-socket.ts` | 189 | 179 | -10 | 180 |
| `server/preview-sockets.ts` | `features/preview/preview-sockets.ts` | 188 | 178 | -10 | 179 |
| `features/jobs/command.ts` | Same | 180 | 180 | 0 | 181 |
| New | `features/preview/index.ts` | — | 189 | — | 191 |
| New | `features/preview/lifecycle.ts` | — | 179 | — | 180 |
| New | `features/preview/runtime.ts` | — | 194 | — | 195 |
| `preview/agent-address.ts` | `features/preview/launch-part.ts` (split) | 700 | 185 | -515 | 186 |
| `preview/host.ts` | `features/preview/host-pages.ts` (split) | 190 | 205 | +15 | 206 |
| `preview/host.ts` | `features/preview/host-types.ts` (split) | 190 | 148 | -42 | 149 |
| `preview/host.ts` | `features/preview/host-download.ts` (split) | 190 | 205 | +15 | 206 |
| `preview/host.ts` | `features/preview/host-entry.ts` (split) | 190 | 206 | +16 | 207 |
| `preview/host.ts` | `features/preview/host-ownership.ts` (split) | 190 | 205 | +15 | 206 |
| New | `features/preview/agent-tools.testkit.ts` | — | 173 | — | 174 |
| New | `features/preview/boot.testkit.ts` | — | 158 | — | 159 |
| New | `features/preview/capability.testkit.ts` | — | 152 | — | 153 |
| New | `features/preview/harness-parity.testkit.ts` | — | 156 | — | 157 |
| New | `features/preview/launch-part.testkit.ts` | — | 158 | — | 159 |
| New | `runs/removal-release-probe.testkit.ts` | — | 152 | — | 153 |

</details>

<details><summary>S2 · Activity · 41923cc7f → c17e1feac</summary>

The last three rows use `a660cdf09` as their before commit. Jobs measured
180 on both bases. Browser coverage rose from 129 to 130 files with
`activity-preview-absent.e2e.ts`. These are **raw** deltas, not a like-for-like
comparison. The omission test accounts for the jobs control increase; do not assign
other changes to code alone. The service took CI progress handling from routes.
`CountedLifecycle` moved out of the feature testkit. The plugin entry, tracker access
and HTTP registration fixture are new.

| Source | Destination | Before | After | Δ | At S4 |
| --- | --- | ---: | ---: | ---: | ---: |
| `activity/activity.testkit.ts` | `features/activity/activity.testkit.ts` | 159 | 157 | -2 | 157 |
| `activity/activity.testkit.ts` | `runs/counted-lifecycle.testkit.ts` (split) | 159 | 160 | +1 | 160 |
| `activity/demand.ts` | `features/activity/demand.ts` | 325 | 176 | -149 | 176 |
| `activity/publisher.ts` | `features/activity/publisher.ts` | 324 | 175 | -149 | 175 |
| `activity/read-model.ts` | `features/activity/read-model.ts` | 328 | 179 | -149 | 179 |
| `activity/requests.ts` | `features/activity/requests.ts` | 330 | 182 | -148 | 182 |
| `activity/text.ts` | `features/activity/text.ts` | 329 | 179 | -150 | 179 |
| `activity/tool-activity.ts` | `features/activity/tool-activity.ts` | 172 | 179 | +7 | 179 |
| `activity/wait.ts` | `features/activity/wait.ts` | 329 | 180 | -149 | 180 |
| `features/jobs/command.ts` | Same | 180 | 181 | +1 | 181 |
| `server/activity-project-topic.ts` | `features/activity/project-topic.ts` | 323 | 174 | -149 | 174 |
| `server/activity-routes.ts` | `features/activity/routes.ts` | 322 | 172 | -150 | 172 |
| `server/activity-routes.ts` | `features/activity/service.ts` (split) | 322 | 174 | -148 | 174 |
| `server/activity-sources.ts` | `features/activity/sources.ts` | 323 | 174 | -149 | 174 |
| `server/activity-topic.ts` | `features/activity/topic.ts` | 323 | 172 | -151 | 172 |
| New | `features/activity/index.ts` | — | 186 | — | 187 |
| New | `features/activity/register-http-routes.testkit.ts` | — | 152 | — | 152 |
| New | `features/activity/tracker.ts` | — | 174 | — | 174 |
| `workflows/run/session-events.ts` | Same | 584 | 585 | +1 | 586 |
| `workflows/run/cut-off-work.ts` | Same | 807 | 809 | +2 | 810 |
| `core/live-topic-registry.ts` | Same | 757 | 759 | +2 | 760 |

</details>

<details><summary>S3 · Autosave and launch configuration · c17e1feac → 64437412e</summary>

Both selections included 130 browser files. These are the final integrated counts,
including the two shared helpers extracted from the Settings modules.

| Source | Destination | Before | After | Δ | At S4 |
| --- | --- | ---: | ---: | ---: | ---: |
| `agent-config/catalog.ts` | Same | 898 | 899 | +1 | 899 |
| `agent-config/files.ts` | Same | 839 | 334 | -505 | 334 |
| `agent-config/files.ts` | `agent-config/read.ts` (split) | 839 | 832 | -7 | 832 |
| `agent-config/model-settings/shared.ts` | Same | 781 | 781 | 0 | 781 |
| `agent-config/models.ts` | Same | 825 | 826 | +1 | 826 |
| `agent-config/seed.ts` | Same | 580 | 581 | +1 | 581 |
| `agent-config/service.ts` | Same | 327 | 327 | 0 | 327 |
| `agent-config/validate.ts` | Same | 840 | 335 | -505 | 335 |
| `agent-config/validate.ts` | `agent-config/jsonc.ts` (split) | 840 | 833 | -7 | 833 |
| `autosave-cleanup.ts` | Same | 837 | 838 | +1 | 838 |
| `autosave-commit.ts` | Same | 782 | 783 | +1 | 783 |
| `autosave-git.ts` | Same | 790 | 791 | +1 | 791 |
| `autosave-group.ts` | Same | 850 | 851 | +1 | 851 |
| `autosave-holders.ts` | Same | 790 | 791 | +1 | 791 |
| `autosave-removal-slots.ts` | Same | 590 | 591 | +1 | 591 |
| `autosave-windows.ts` | Same | 850 | 851 | +1 | 851 |
| `core/runner-config-files.ts` | Same | 838 | 838 | 0 | 838 |
| `core/runner-model-settings.ts` | Same | 150 | 150 | 0 | 150 |
| `features/jobs/command.ts` | Same | 181 | 181 | 0 | 181 |
| `plugin/model-settings.ts` | Same | 770 | 770 | 0 | 770 |
| `plugin/runner-kit.ts` | Same | 838 | 838 | 0 | 838 |
| `runners/antigravity/model-settings.ts` | Same | 345 | 345 | 0 | 345 |
| `runners/claude/model-settings.ts` | Same | 698 | 698 | 0 | 698 |
| `runners/codex/model-settings.ts` | Same | 411 | 411 | 0 | 411 |
| `runners/opencode/model-settings.ts` | Same | 369 | 369 | 0 | 369 |
| `runners/pi/model-settings.ts` | Same | 356 | 356 | 0 | 356 |
| `workflows/run/continuation-session.ts` | Same | 580 | 581 | +1 | 581 |
| `workflows/run/launch-read-resolver.ts` | Same | 810 | 811 | +1 | 811 |
| `workflows/run/run-settlement.ts` | Same | 587 | 588 | +1 | 588 |
| `workflows/run/step-loop.ts` | Same | 581 | 582 | +1 | 582 |
| `workflows/run/worktree-autosave.ts` | Same | 634 | 635 | +1 | 635 |
| `worktree-manifest.ts` | Same | 584 | 585 | +1 | 585 |

</details>

<details><summary>S4 · Home migration · 64437412e → 688a74690</summary>

Both selections included 130 browser files. Compare the new shell adapter with each
of the three paths it wraps. The after and S4 columns refer to the same commit.

| Source | Destination | Before | After | Δ | At S4 |
| --- | --- | ---: | ---: | ---: | ---: |
| `boot.ts` | Same | 360 | 360 | 0 | 360 |
| `built-in-cli-commands.ts` | Same | 360 | 360 | 0 | 360 |
| `cli-dispatch.ts` | Same | 183 | 183 | 0 | 183 |
| `core/cli-registry.ts` | Same | 980 | 980 | 0 | 980 |
| `features/jobs/command.ts` | Same | 181 | 181 | 0 | 181 |
| `home/command.ts` | Same | 997 | 997 | 0 | 997 |
| `home/entry-authorization.ts` | Same | 1084 | 1084 | 0 | 1084 |
| `home/entry.ts` | Same | 359 | 359 | 0 | 359 |
| `home/install-marker.ts` | Same | 1085 | 1085 | 0 | 1085 |
| `home/leases.ts` | Same | 526 | 526 | 0 | 526 |
| `home/migrate.ts` | Same | 371 | 371 | 0 | 371 |
| `home/migration-account-source.ts` | Same | 504 | 504 | 0 | 504 |
| `home/migration-accounts.ts` | Same | 370 | 370 | 0 | 370 |
| `home/migration-boot.ts` | Same | 371 | 371 | 0 | 371 |
| `home/migration-claim.ts` | Same | 369 | 369 | 0 | 369 |
| `home/migration-cli.ts` | Same | 369 | 369 | 0 | 369 |
| `home/migration-files.ts` | Same | 505 | 505 | 0 | 505 |
| `home/migration-guard.ts` | Same | 1084 | 1084 | 0 | 1084 |
| `home/migration-plan.ts` | Same | 370 | 370 | 0 | 370 |
| `home/migration-process.fixture.testkit.ts` | Same | 152 | 152 | 0 | 152 |
| `home/migration-record.ts` | Same | 503 | 503 | 0 | 503 |
| `home/migration.testkit.ts` | Same | 165 | 165 | 0 | 165 |
| `home/private-files.ts` | Same | 1154 | 1154 | 0 | 1154 |
| `home/write-lock.ts` | Same | 1151 | 1151 | 0 | 1151 |
| `managed-install/launcher.ts` | Same | 372 | 372 | 0 | 372 |
| `managed-install/layout.ts` | Same | 373 | 373 | 0 | 373 |
| `packages/web/e2e/home-recovery-fixture.ts` | Same | 138 | 138 | 0 | 138 |
| `serve-boot.ts` | Same | 173 | 173 | 0 | 173 |
| `serve-command.ts` | Same | 167 | 167 | 0 | 167 |
| `server-install/group-migrate.ts` | Same | 352 | 352 | 0 | 352 |
| `server-install/migrate-cli.ts` | Same | 348 | 348 | 0 | 348 |
| `server-install/migrate-journal.ts` | Same | 352 | 352 | 0 | 352 |
| `server-install/migration-report.ts` | Same | 364 | 364 | 0 | 364 |
| `server-install/server-migrate.testkit.ts` | Same | 156 | 156 | 0 | 156 |
| `server-install/state.ts` | Same | 383 | 383 | 0 | 383 |
| `server-install/strategies.ts` | Same | 365 | 365 | 0 | 365 |
| `server-install/types.ts` | Same | 394 | 394 | 0 | 394 |
| `server/start-server.ts` | Same | 186 | 186 | 0 | 186 |
| `home/migrate.ts` | `home-migration.ts` (split) | 371 | 369 | -2 | 369 |
| `home/migration-boot.ts` | `home-migration.ts` (split) | 371 | 369 | -2 | 369 |
| `home/migration-cli.ts` | `home-migration.ts` (split) | 369 | 369 | 0 | 369 |

</details>

<details><summary>Additional reference paths · c8fc15871 → 688a74690</summary>

These paths did not move. The same browser coverage change (129 → 130) applies;
the deltas describe the whole period, not individual slices.

| Source | Destination | Before | After | Δ | At S4 |
| --- | --- | ---: | ---: | ---: | ---: |
| `workflows/run.ts` | Same | 583 | 585 | +2 | 585 |
| `workflows/run/compose.ts` | Same | 578 | 580 | +2 | 580 |
| `server/project-context.ts` | Same | 343 | 346 | +3 | 346 |
| `plugin/api.ts` | Same | 486 | 490 | +4 | 490 |
| `lint/layer-import.ts` | Same | 160 | 161 | +1 | 161 |
| `core/server-hook-registry.ts` | Same | 768 | 773 | +5 | 773 |
| `runs/removal-slots.ts` | Same | 940 | 951 | +11 | 951 |

</details>

#### After step 5

Preview remains one plugin. The later split into a browser and the part that starts the
dev server and drives the browser is still open (owner direction, 2026-12-06).

The direction after step 5 is decided (owner, 2026-12-14): prove that a feature loads from
outside the product, as [ADR 0071](../../docs/adr/0071-keep-runner-folders-self-contained.md)
did for runners. Step 6 follows it (owner, 2026-12-15), then installation with a trust decision.

The core imports no feature, but features import the core by relative path. A text search at
`f0df132e9` on 2026-12-14 finds 473 imports, from the non-test files of the 12 feature
folders, of 143 modules outside the importing folder; more than 100 of those modules are
imported for a value. The counts are approximate. Jobs has the fewest imports (13), reports
the next (15) and conversations the most (79). Reports imports the fewest modules for a value
(4). Five modules are imported for a value by four or more features, so a feature kit has no
single obvious content and grows feature by feature.

A feature kit is the part of the public plugin entry (`@hearsay-tools/squawk/plugin`) that
gives a feature the core code it needs, in place of a relative import. The runner kit is the
same thing for runners ([ADR 0070](../../docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md)).

The first epic (hearsay-tools/squawk#5342, filed on 2026-12-14) adds a first feature kit and
moves reports onto it. Its proof follows the runners: the built reports folder, copied
unchanged into `<config>/plugins/`, loads from the release tarball with no bundled reports
and no `node_modules` folder above it. A lint rule for feature folders holds the result: an
empty list for reports and a shrink-only list for the other 11 features. The [design](2026-12-14-feature-kit.md) and
[ADR 0080](../../docs/adr/0080-share-the-artifact-index-through-the-feature-kit.md) keep
all published artifacts in core and HTML policy in reports. Delivery: hearsay-tools/squawk#5345
(index), hearsay-tools/squawk#5346 (kit), hearsay-tools/squawk#5347 (lint),
hearsay-tools/squawk#5348 (tarball) and hearsay-tools/squawk#5349 (live proof).

Rule 5: complete Squeal selections on 2026-12-14 (`squeal status <path> --json`,
`.selection.testFiles | length`, paths under `packages/cezar/src/`). These count selected
files, not passes. Directory selection counts tests inside the folder. Both tests moved out.

| Path | Before `9d2162080` | After `b96075a0f` |
| --- | ---: | ---: |
| `plugin/resolve-hook.ts` | 694 | 694 |
| `plugin/feature.ts` | absent | 169 |
| `features/reports/` | 2 | 0 |
| `features/reports/reports-index.ts` | 176 | 176 |
| `features/jobs/command.ts` | 181 | 183 |

The second epic (hearsay-tools/squawk#5353): **Done** on 2026-12-15. The other 11 features
now use public plugin entries for routes, validation and shared schemas. The
[design](2026-12-14-feature-plugin-entries.md) and
[ADR 0081](../../docs/adr/0081-expose-the-running-contract-through-mirrored-plugin-subpaths.md)
keep feature schemas in the running contract until their cockpit views move. Step 6 moves
a rich screen as a component on a cockpit UI kit (hearsay-tools/squawk#5397).
The release tarball proof validates the `text-files` host plugin's response with the artifact
schema without a `node_modules` ancestor. Reports still owns its schemas. No second bundled
feature moved outside the product.

Delivery: hearsay-tools/squawk#5355 and hearsay-tools/squawk#5356 (kit),
hearsay-tools/squawk#5357 (contract entry and activity), hearsay-tools/squawk#5358
(automations and webhooks), hearsay-tools/squawk#5359 (conversations and workers),
hearsay-tools/squawk#5360 (GitHub and pull requests), hearsay-tools/squawk#5361 (hosts and
preview) and hearsay-tools/squawk#5362 (tarball proof, lint guard and documentation).

Across all 12 `cez/feature-folder-escape` lists, exceptions fell from 684 to 431. These are
baseline rows, not import sites. Reports stayed at zero. The route kit also replaced two
`server/server-types.ts` rows. The remaining core modules need feature-specific kit designs.

| Target | Before `c2c57fa00` | After `1a62ebb29` |
| --- | ---: | ---: |
| Kit sweep (relative `plugin/index.ts`, `zod`, `hono`, `server/validators.ts`) | 76 | 0 |
| Private contract package | 175 | 0 |
| Other packages (`@modelcontextprotocol/sdk` in `mcp`, `ws` in `preview`) | 7 | 7 |
| Core modules | 426 | 424 |
| Total | 684 | 431 |

Rule 5: complete Squeal selections (`squeal status --json <path>`, `selection.complete: true`).
Each count includes 130 browser E2E specs. These are selected test files, not passes.

| Path under `packages/cezar/src/` | Before `c2c57fa00` | After `1a62ebb29` |
| --- | ---: | ---: |
| `plugin/feature.ts` | 178 | 297 |
| `plugin/resolve-hook.ts` | 694 | 697 |
| `plugin/contract-modules.ts` | absent | 710 |
| `features/automations/index.ts` | 189 | 189 |
| `features/hosts/index.ts` | 194 | 194 |
| `features/jobs/command.ts` | 183 | 183 |

### Step 6: cockpit slots

The cockpit shell and the basics are core (owner decision, 2026-11-26). Until this step, a
feature's view stays in the cockpit and hides when the feature's plugin is not loaded.

The owner chose this step as the next direction and set its model on 2026-12-15. A plugin says
what it adds and where, as data, and the cockpit draws it with its own components. This must
still work when the plugin moves to a folder outside the product. The cockpit is built at
release, so a plugin in `<config>/plugins/` cannot add code to it; data reaches it over the
server API while the product runs. A sandboxed frame
([ADR 0057](../../docs/adr/0057-run-report-scripts-in-a-nested-opaque-frame.md)) is a last
resort for content that data cannot describe, not the main tool. The model first excluded
every outside React component from the cockpit. For a whole screen the owner changed that on
2026-12-15; the rich screen paragraphs below give the decision.

Two parts of the product already work this way. A plugin wait kind shows in a task's activity
from a summary text (`packages/contract/src/waits.ts`, `kind: 'plugin'`). A Supervisor Card
shows from fields that its kind supplies.

A count at `20b41855c` on 2026-12-15: the cockpit has 676 non-test files, and 26 files of
its shell read a feature's availability by name. The table keeps those size estimates and
shows the places still needed after [cockpit items](2026-12-15-cockpit-items.md)
([ADR 0082](../../docs/adr/0082-cockpit-items.md)):

| Feature | Its view code | Places it needs |
| --- | --- | --- |
| Reports | 705 lines | Page, task pane tab |
| Activity | 47 files, 7,435 lines | Page |
| Automations | 18 files, 2,204 lines | Page, task list filter |
| GitHub | 26 files, 4,235 lines | Navigation item, page, task pane |
| Webhooks | 5 files, 582 lines | Settings section, new-task option, task menu item |
| Preview | 26 files, 4,246 lines | Task pane |
| Workers, conversations | Parts of the task page and the new-task form | New-task option, task menu item |
| Hosts | About 17 files | Rail item, new-task option |
| Pull requests | The card views | None: cards are data already |

The command palette builds its entries from the navigation, so a navigation item also gives
the palette entry.

The first epic (hearsay-tools/squawk#5382, done on 2026-12-15) adds the first two places: the
navigation, and the activity section of a task. Reports, Activity and Automations supply their
navigation item, and the automations plugin supplies the line that says an automation started
the task. The proof is from outside the product: the reports plugin in `<config>/plugins/`
still shows its item, and a test plugin adds one item to each place.

The Workers section of a task is core, not a plugin item: it shows the tasks that a task
supervises, from a core route, and it has no gate on the workers plugin. It is the reference
for a second shape of the task activity place, a list section with rows and actions. The first
epic adds the line shape only.

A rich screen was the open question. The Reports list or the Activity board is React code that
is built into the cockpit, so it does not travel with a plugin that moves out. The
[comparison](2026-12-15-plugin-rich-screens-comparison.md) (hearsay-tools/squawk#5381, done on
2026-12-15) built the Reports page in two ways, each with the reports plugin in
`<config>/plugins/`: general views that the cockpit ships and a plugin fills with data, and a
screen file that the plugin ships and the cockpit loads. Both worked. Its paper study found
that Activity, Automations, GitHub and the Workers section do not fit general views, because
each has logic of its own that runs in the browser. It recommended general views for plugin
screens, with those custom screens kept in the cockpit.

The proof (hearsay-tools/squawk#5394, done on 2026-12-15) then moved a custom screen on a
prototype branch. The Automations screen left the cockpit as a browser module that loads
through an import map and uses one cockpit UI kit entry, and its four browser test files did
not change. Reports became one ready-made kit component of 69 lines. The same note records the
result and the costs that the proof did not solve.

The owner decided on 2026-12-15: components. A plugin ships a screen as a browser module on
the cockpit UI kit. A simple screen uses a ready-made kit component, so no screen format in
JSON is built. Small items stay data
([ADR 0082](../../docs/adr/0082-cockpit-items.md)). Three shapes were compared:

| Shape | A simple screen | A custom screen |
| --- | --- | --- |
| Data only | A data descriptor | Stays cockpit code |
| Components (chosen) | One ready-made component of a cockpit UI kit | Kit parts and the plugin's own code |
| Both | A data descriptor | A component |

The trust rule in `VISION.md` changed in hearsay-tools/squawk#5399. Agent HTML stays
in a sandboxed frame. An operator-installed plugin may ship trusted browser modules.

The second epic (hearsay-tools/squawk#5397, [ADR 0083](../../docs/adr/0083-plugin-screen-components.md))
delivered the screen loader, CSS build, lint rules and `@hearsay-tools/squawk/cockpit-kit`.
Reports uses `ListDetailScreen`. Automations composes kit controls and nested routes.
Both screens and their unit tests now live in their feature folders. The `packages/web`
build contains no Reports or Automations screen chunks.

A review on 2026-12-16 checked the second epic against its acceptance criteria at `e830296c6`.
Six of the seven hold. The proof of one React in source mode is only a unit test. Two issues
hold the rest. With a remote host open, the cockpit loads that host's screen module through the
host gateway (hearsay-tools/squawk#5446). Six smaller gaps in tests and parity are in
hearsay-tools/squawk#5447.

The third epic (hearsay-tools/squawk#5450, [spec](2026-12-16-embedded-cockpit-places.md), [ADR 0084](../../docs/adr/0084-embedded-cockpit-places.md)) is done across slices S1–S6 (hearsay-tools/squawk#5458 through hearsay-tools/squawk#5463). It added four server-described embedded data places (`registerCockpitTaskTab`, `registerCockpitTaskFilter`, `registerCockpitTaskRowLabel`, and `registerCockpitPageAction`) and extended `registerCockpitScreen` with `subRoutes`, `entityExists` (`GET /api/v1/p/:projectId/cockpit/screen-entity`), `workspaceEvents`, and derived in-app link prefixes. Reports and Automations moved onto those registrations, `packages/web/src` production code carries zero Reports-feature or Automations names guarded by `cez/no-plugin-feature-in-cockpit` and CSS checks with zero baseline entries, and `packages/web/e2e/embedded-cockpit-places.e2e.ts` proves a host-folder fixture plugin fills all three embedded task places locally and over a remote host gateway with zero remote plugin JS/CSS requests (hearsay-tools/squawk#5446).

A review on 2026-12-17 checked the third epic against its acceptance criteria at `66ee6cd0a`.
Four of the seven hold fully and three hold with a limit. No saved field changed. Two issues
hold the rest. With a remote host open, the host gateway forwards an HTML answer unchanged, so
a plugin `route` link can open a remote document on the main origin
(hearsay-tools/squawk#5497). The other gaps are in hearsay-tools/squawk#5498: the live feed
prepares row labels for each task update, the cockpit does not check two payloads of a remote
host, the guard matches exact forms only, and one browser proof is thin.

The owner chose on 2026-12-16 to split the embedded places. The new-task option, the task menu item
and the settings field belong to Webhooks. Two of them have state and save actions of their
own, so they need a place that takes a plugin component.

The fourth epic (hearsay-tools/squawk#5499, [spec](2026-12-17-component-places.md),
[ADR 0085](../../docs/adr/0085-component-places.md)) delivered settings sections and embedded
fields as data or components, task menu requests and dialogs, new-task options, header badges,
sidebar-only marks and transcript notes. Webhooks now supplies its own settings field and
hand-off dialog. The cockpit reads data from the active host but loads component JavaScript
and CSS only from the main server. A remote-only component shows a notice instead.

The [browser proof](../../packages/web/e2e/component-places.e2e.ts) uses a host-folder plugin
directly, through a remote host and with its contributions absent. The cockpit lint rule
`cez/no-plugin-feature-in-cockpit` and CSS checks now guard Webhooks in `packages/web/src`
with zero baseline entries. The remaining Webhooks server `feature-folder-escape` entries are separate work.

A review at `8a922921c` found that the fourth epic works and keeps saved webhooks, tokens,
tasks and transcripts readable. Two follow-ups record its gaps. hearsay-tools/squawk#5659: five
cockpit tests can no longer fail, three cockpit tests import the Webhooks folder, and two
browser proofs and the guard are thin. hearsay-tools/squawk#5660: the new-task option place
keeps a value only for Webhooks, a hand-off note loses its line breaks in the transcript,
and four places drop invalid plugin data without a warning.

After the fourth epic every kind of place exists: navigation items, task lines, screens, data
places and component places. Later epics move the Activity and GitHub screens, the Preview
pane and the Workers section of a task onto them. These moves wait (owner, 2026-12-21): the
four stations shell (hearsay-tools/squawk#5567) changes the GitHub page and the task page, so
a move now would edit the same files.

Where tests live (owner, 2026-12-15): a test lives with the thing it proves. A feature test
proves the feature's own routes, logic and data. It lives in the feature folder, uses only the
public plugin entries and a public test kit, and moves out with the plugin. A place test proves
that a place in the core works for any plugin: a navigation item that the cockpit draws, or the
cockpit with a feature absent. It stays in the core and uses a small test plugin. A product test
proves the assembled product: each feature tool on each runner, route parity, boot. It stays at
product level in this repository. Browser tests follow the code that draws. With items as data
that code is the cockpit, so those tests stay with it and a plugin tests its data. A screen
module that a plugin ships has unit tests of its own in its feature folder, on a kit test
helper. By this rule its browser tests move with it too. They stay in `packages/web/e2e/`
while the feature ships in this repository, because the package publishes no browser test harness.

A count at `94ebd269d`: the feature folders hold 164 test files and 56 test helper files, and
169 of these 220 files import a file outside their folder. `cez/feature-folder-escape` checks
product files only, except in `plugins/reports/`, where it also checks the tests. The browser
tests are 130 files in `packages/web/e2e/`, with 46 helper modules and one Vitest config. Two of the three things that feature tests need before they can move exist:
public test kits (`@hearsay-tools/squawk/plugin/test` and `@hearsay-tools/squawk/cockpit-kit/test`), and Reports,
which passes its tests against the installed package. The third is the folder rule extended to the
tests of the other 11 features. No issue is filed for it yet.

After step 6 the order is (owner, 2026-12-15): first plugins that someone can install, with a
trust decision (delivered, see below); then more feature kit work on the exceptions that
`cez/feature-folder-escape` still lists (431 on 2026-12-15, 396 at `7cfd61287`).

Installable plugins are delivered (epic hearsay-tools/squawk#5661, [spec](2026-12-21-installable-plugins.md),
[ADR 0087](../../docs/adr/0087-installable-plugins.md)), before the remaining step 6 moves.
`hsq plugins install`, `update` and `remove` manage packages from git, a folder, a tarball or npm.
A person trusts the exact files of a package before its code runs. The main plugin entries and two
test kits are stable. Reports is the first feature in a package of its own, `plugins/reports/`. It
builds and passes its tests outside this repository against the published package, and Squawk still
bundles it.

A review at `46e38c065` found four of the epic's seven acceptance criteria hold fully and three
with a limit. Two follow-ups record the gaps. hearsay-tools/squawk#5735: `--yes` accepts a plugin
inside a task, and ADR 0087 does not say what the trust step protects. hearsay-tools/squawk#5736:
a nightly or pull-request build has a prerelease version, so an installed plugin with a normal
`engines.squawk` range does not load there; `update` cannot repair lost files; the cockpit does
not show a skipped plugin; and only the folder source is proven end to end, on a copy of
`plugins/reports/` that one CI test makes.

Webhooks is the first feature outside the Squawk package (epic hearsay-tools/squawk#5737,
[spec](2026-12-22-webhooks-external-plugin.md), [ADR 0088](../../docs/adr/0088-unbundle-webhooks.md)).
It lives in [hearsay-tools/squawk-plugin-webhooks](https://github.com/hearsay-tools/squawk-plugin-webhooks),
the first plugin in a repository of its own, and users install it from npm. It needs a URL and an
external service, so `VISION.md` principle 1 puts it outside the package. A user with saved
webhooks gets a notice with the install command, and the saved webhooks work after the install.
The tests of each release candidate run the newest released plugin, so a Squawk change that breaks
it stops the release. A rollback to a version with its own Webhooks runs no plugin test.

A review at `289d56142` found all seven acceptance criteria of the Webhooks epic hold. Squawk
0.20.0 is the first stable release without Webhooks. The review found two limits.
hearsay-tools/squawk#5888: the check with the released plugin runs only in the nightly and on a
release candidate, so a breaking change reaches `dev`, pull request and nightly builds first; the
plugin repository tests its changes and releases against one pinned nightly; and the upgrade of a
user with saved webhooks was proven once, by hand. hearsay-tools/squawk#5889: the trust step
follow-up hearsay-tools/squawk#5735 holds on three of six criteria and in part on three. The
refusal inside a task reads one environment variable, and ADR 0087 says more than that. The other
follow-up, hearsay-tools/squawk#5736, holds on all seven criteria.

The plugin work continues in two epics (owner, 2026-12-24): hearsay-tools/squawk#5829 makes a
plugin easy to write and maintain, and hearsay-tools/squawk#5836 adds a marketplace and
installation from the cockpit ([spec](2026-12-25-plugin-marketplace.md)). They run before the four
stations shell (owner, 2026-12-25), so the GitHub, Preview and Activity moves still wait.
`cez/feature-folder-escape` lists 372 exceptions at `289d56142`. The 24 Webhooks exceptions were
removed with the feature, and the 372 do not include them.

When the GitHub views move, the forge routes in `server/forge-routes.ts` stay in core and get
forge-neutral names: the `/api/v1/github/*` URLs, the cockpit client calls and the contract's
`github*` schema names. The routes serve every forge, so no forge plugin may need the GitHub
feature (owner decision, 2026-11-29, hearsay-tools/squawk#4478).

### Track: remote execution

A runner says which agent CLI runs. A host says where it runs. Today the second answer is
always the machine that runs Squawk. Hosted mode (`HSQ_REMOTE=1`) serves the cockpit to a
remote browser, and every task still runs on the cockpit's machine.

The shape is decided (owner decision, 2026-11-30) and shipped (epic hearsay-tools/squawk#4536,
all six slices merged on `main`): every machine runs a full Squawk server with its own run engine,
run store, projects and agent logins, and one cockpit reaches the other servers through its own
server. The [multi-host cockpit spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-30-multi-host-cockpit.md),
[ADR 0077](../../docs/adr/0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md), and
[docs/areas/hosts.md](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/docs/areas/hosts.md) record the design, gateway rules, same-version
rule, start claim, and measured limits. It changed no run state.

The other shape, one run store with the agent on another machine behind an execution host
seam, is not planned. A draft of it drew 15 Critical review findings, and most of them exist
only because the run engine and the agent would sit on different machines. The spec's Evidence
section records this.

The orchestrator MCP server ([spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-27-orchestrator-mcp-server.md)) stays the way an
outside orchestrator drives several Squawk servers: `hsq mcp` over SSH
(hearsay-tools/squawk#4401) and an HTTP endpoint with bearer tokens (hearsay-tools/squawk#4402).

Machines that are created and destroyed for a task come after the first version, and the spec
lists the order.

### Track: task supervision

"Worker" is not a concept of the core (owner decision, 2026-11-30). A worker is a task that
another task supervises. The layer map called `delegation/` a feature with no removal planned,
but 53 of the 70 entries in `layer-import.baseline.json` are core files that import it, and
17 core files exist only for workers, families and their messages, in about 2,600 lines. `hsq worker` and `hsq task` are
also two stacks for one idea: start, steer, wait, read the result, stop and remove a task.

The [task supervision spec](2026-11-30-task-supervision-primitives.md) holds the decomposition.
The core holds seven primitives, each an ability of every task: task, workspace, actor and
grants, supervisor, inbox, events and waits, result. One task API serves a person, an outside
client and a task. What stays a feature is the agent's surface for starting tasks, and
conversations between tasks.

The track has six epics and is not a numbered step. Its first epic moves shared helper code
into the core and removes 23 baseline entries. Its next three epics give every task a
result, a server-held wait and a verified removal, so the orchestrator MCP server gains them.
Epic hearsay-tools/squawk#4589 tracks the whole track. E1 (hearsay-tools/squawk#4590) is done; it
changed no behavior and had no spec of its own. E2 (hearsay-tools/squawk#4627,
[spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-12-01-task-results.md)) is done on 2026-12-02 across S1–S4 (hearsay-tools/squawk#4628,
hearsay-tools/squawk#4629, hearsay-tools/squawk#4630, hearsay-tools/squawk#4631): every task keeps
a stored result under `runs/<runId>-results/` with pre-removal capture, top-level
`workerAcknowledgements` separation, read-only `GET /runs/:id/result` / `hsq task result` / MCP
`task_result`, and read-only cockpit stored-diff fallback in Changes, Split workbench, and
`RunDiff`. `layer-import.baseline.json` stays at **47** entries (**30** in `delegation/`), and
`RUN_DATABASE_SCHEMA_VERSION` stays at **16**. E3 (hearsay-tools/squawk#4702,
[spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-12-02-task-waits.md)) is done on 2026-12-03 across S1–S4 (hearsay-tools/squawk#4703 to
hearsay-tools/squawk#4706): `runs/lifecycle.ts` publishes `run.attention-changed` and
`run.execution-ended`, `features/webhooks/` subscribes to `run.attention-changed`, core
`kind: 'task'` and delegation `kind: 'request'` replace `worker`/`peer` in memory and on
`cezar_wait` (with schema-16 boundary mapping and `taskWaitExtras`), and `POST /runs/wait` holds
`hsq task wait`, `hsq task start --wait`, and MCP `task_wait` on the server with `--for`/`for`
and default `mode: 'any'` (plus `one`). `layer-import.baseline.json` drops to **44** entries
(**27** in `delegation/`), and `RUN_DATABASE_SCHEMA_VERSION` stays at **16**. E4 (hearsay-tools/squawk#4760,
[spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-12-03-task-workspaces.md)) is done on 2026-12-04 across S1–S6 (issues
hearsay-tools/squawk#4761 to hearsay-tools/squawk#4766; PRs hearsay-tools/squawk#4771,
hearsay-tools/squawk#4787, hearsay-tools/squawk#4792, hearsay-tools/squawk#4820,
hearsay-tools/squawk#4826, and S6): every task carries `workspace.kind` (`owned`, `shared`,
`project`) with ownership receipts on new plain `owned` tasks, one core verified removal
(`workspaces/task-removal.ts`) serves `worker destroy`, `DELETE /runs/:id` (with `teardownWarning`
toast), `POST /runs/:id/remove-worktree`, and directory-only `reclaimWorktree`, and every task runs
inside core `TaskScopes` (`task-scope/`) with `.execution.json`, `.processes.json`, `.scope.json`,
and deferred `TaskScratchCleanup` (`runs/scratch-cleanup.ts`). `layer-import.baseline.json` drops
to **41** entries (**24** in `delegation/`, `worker-scope/` removed from `feature:workers`), and
`RUN_DATABASE_SCHEMA_VERSION` stays at **16**. E5 (hearsay-tools/squawk#4774,
[spec](2026-12-03-task-supervisor.md)) is done on 2026-12-04 across S1–S7 (issues
hearsay-tools/squawk#4775 to hearsay-tools/squawk#4781; PRs hearsay-tools/squawk#4845,
hearsay-tools/squawk#4849, hearsay-tools/squawk#4850, hearsay-tools/squawk#4864,
hearsay-tools/squawk#4880, hearsay-tools/squawk#4901 and hearsay-tools/squawk#4903): `RunRecord` and `RunSummary` carry
top-level `supervisorRunId`, pinned launch settings (`effort`, `execution-identity`,
`execution-settings`), session credentials (`core/session-credentials.ts`), and the private
loopback listener (`core/session-transport.ts`) live in core with `core:session-credential` and
`delegation:instructions` replacing `setDelegationProvisioner`, core done gate reads
`supervisorRunId` and the 14th sealed registry `CompletionObligationRegistry`
(`SquawkPluginApi.registerCompletionObligation`), supervised task questions and park/hold notices
post directly as schema-16 `source: 'lifecycle'` inbox entries (`hsq worker answer` and
interactive cockpit `AskCard` with `"Supervisor notified"` badge and `readOnly` mode), and
conversation reconciliation moves to `delegation/conversation-reconciler.ts` behind a per-project
core `FamilyReconcileParticipant` (E6 S5 moves its registration onto `SquawkPluginApi`).
`layer-import.baseline.json` drops to **17** entries (**0** in `delegation/`). E5 adds no
`RUN_DATABASE_SCHEMA_VERSION` bump; main is at **17** because of hearsay-tools/squawk#4879, not E5.
E6 (hearsay-tools/squawk#4804, [spec](2026-12-03-task-actors.md)) is done on 2026-12-06 across S1–S7
(issues hearsay-tools/squawk#4805 to hearsay-tools/squawk#4811; PRs hearsay-tools/squawk#4925,
hearsay-tools/squawk#4942, hearsay-tools/squawk#4949, hearsay-tools/squawk#4955,
hearsay-tools/squawk#4972, hearsay-tools/squawk#4982, and S7 PR hearsay-tools/squawk#4993): `CoreSessionController` and
`core/task-actor-policy.ts` serve task actors on the unified `/runs*` API (18-route default-deny
allowlist, uniform `403 denied_scope`), inside-task `hsq task` binds strictly to session credentials
and adds `remove`, all nine `cezar_*` agent tools become `squawk_*` with no runtime alias (stored
through `runs/task-wait-codec.ts` with no schema bump; `RUN_DATABASE_SCHEMA_VERSION` stays **17**),
live sessions and outside MCP clients share one `task_*` catalog (`task-cli/task-tools.ts`) with
credential-decided `task_wait` parking and `squawk_wait` dropping `kind: 'task'`, `delegation/` and
`/api/v1/delegation` are deleted while `features/workers/` (`feature:workers`, thin `hsq worker` CLI
over `/runs*`) and `features/conversations/` (`feature:conversations`, `hsq message`,
`/api/v1/conversations/*`) load solely through `SquawkPluginApi` (`boot.ts` seals 18 registries,
`layer-import.baseline.json` holds **17** non-worker / **0** `delegation/` or `worker-scope/`
entries, and `cez/bundled-feature-import` is at zero), and the cockpit gates **Allow Squawk
workers** and **Allow task messaging** on `capabilities.workers` / `capabilities.conversations`
while keeping the "Workers" label. Track complete (epic hearsay-tools/squawk#4589);
[ADR 0078](../../docs/adr/0078-supervise-tasks-through-the-task-api-and-bundled-features.md)
records the final supervision architecture and amends
[ADR 0058](../../docs/adr/0058-task-workers.md).

Squeal rule-5 selection counts for E2 (`squeal status <path> --json`, `.selection.testFiles | length`
and `.selection.complete`; all `complete: true`, no `unsynced` reason; measured on S4 branch head
`946447aa1` based on `main` `45fd4e3e3` — S4 changes no service file, so these equal `main` plus
S4's 1 new browser spec `stored-diff.e2e.ts`; each after count includes 116 browser E2E specs,
while the `681e5e5b7` baseline excluded the manual browser group):

| File | Baseline (`681e5e5b7`, non-browser) | After (`946447aa1`, total) | `complete` | Non-browser (`total − 116`) | Non-browser delta |
| --- | ---: | ---: | --- | ---: | ---: |
| `packages/cezar/src/delegation/results.ts` | 660 | 747 | `true` | 631 | −29 |
| `packages/cezar/src/delegation/removal-slot.ts` | 413 | 776 | `true` | 660 | +247 |
| `packages/cezar/src/runs/worker-results.ts` | 694 | 815 | `true` | 699 | +5 |
| `packages/cezar/src/runs/worker-result-commit.ts` | 693 | 815 | `true` | 699 | +6 |
| `packages/cezar/src/runs/retention.ts` | 565 | 685 | `true` | 569 | +4 |
| `packages/cezar/src/runs/run-retention.ts` | 693 | 815 | `true` | 699 | +6 |
| `packages/cezar/src/task-cli/operations.ts` | 109 | 225 | `true` | 109 | 0 |
| `packages/cezar/src/features/mcp/tools.ts` | 35 | 151 | `true` | 35 | 0 |
| `packages/cezar/src/server/runs-routes.ts` | 175 | 293 | `true` | 177 | +2 |
| `packages/cezar/src/runs/task-results.ts` | — | 816 | `true` | 700 | new |
| `packages/cezar/src/runs/task-result-commit.ts` | — | 815 | `true` | 699 | new |
| `packages/cezar/src/runs/task-result-builder.ts` | — | 795 | `true` | 679 | new |
| `packages/cezar/src/runs/task-result-preparation.ts` | — | 742 | `true` | 626 | new |

Squeal rule-5 selection counts for E3 (`squeal status <path> --json`, stdout
`.selection.testFiles | length` and `.selection.complete`; all 15 surviving/new rows
`complete: true`; measured on S4 commit `f20d6e1bd` based on `main` `fadfdfa81`; each after
total includes 117 browser E2E specs vs 116 at `72fef02a7`):

| File | Baseline total (`72fef02a7`) | Baseline unit | After total (`f20d6e1bd`) | After unit (non-e2e) | Unit delta | `complete` |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `packages/cezar/src/runs/lifecycle.ts` | 863 | 747 | 835 | 718 | −29 | `true` |
| `packages/cezar/src/workflows/run/wait-engine.ts` | 585 | 469 | 589 | 472 | +3 | `true` |
| `packages/cezar/src/workflows/run/wait-kinds.ts` | 850 | 734 | 858 | 741 | +7 | `true` |
| `packages/cezar/src/workflows/run/wait-registry.ts` | 587 | 471 | 591 | 474 | +3 | `true` |
| `packages/cezar/src/workflows/wait-scope.ts` | 815 | 699 | 857 | 740 | +41 | `true` |
| `packages/cezar/src/workflows/run/family-reconciler.ts` | 542 | 426 | 545 | 428 | +2 | `true` |
| `packages/cezar/src/delegation/wait.ts` | 540 | 424 | removed in S2 | — | — | — |
| `packages/cezar/src/delegation/wait-kinds.ts` | 752 | 636 | removed in S2 | — | — | — |
| `packages/cezar/src/delegation/conversations.ts` | 745 | 629 | 750 | 633 | +4 | `true` |
| `packages/cezar/src/features/webhooks/webhook.ts` | 159 | 43 | 160 | 43 | 0 | `true` |
| `packages/cezar/src/task-cli/watch.ts` | 233 | 117 | 234 | 117 | 0 | `true` |
| `packages/cezar/src/task-cli/operations.ts` | 225 | 109 | 226 | 109 | 0 | `true` |
| `packages/cezar/src/features/mcp/tools.ts` | 151 | 35 | 152 | 35 | 0 | `true` |
| `packages/cezar/src/server/runs-routes.ts` | 293 | 177 | 295 | 178 | +1 | `true` |
| `packages/cezar/src/workflows/run/task-wait-kind.ts` | — | — | 852 | 735 | new | `true` |
| `packages/cezar/src/workflows/run/task-wait-reconcile.ts` | — | — | 852 | 735 | new | `true` |
| `packages/cezar/src/server/task-wait.ts` | — | — | 294 | 177 | new | `true` |

Squeal rule-5 selection counts for E4 (`squeal status <path> --json`, stdout
`.selection.testFiles | length` and `.selection.complete`; all 22 rows `complete: true`; measured
on `main` `503f01659` after S5 — S6 changes no service file; each after total includes `121` `/e2e/`
browser specs vs `0` at the `1b1d18cc3` baseline):

| File (`1b1d18cc3` → `503f01659`) | Baseline unit (`1b1d18cc3`) | After total (`503f01659`) | After unit (non-e2e) | Unit delta | `complete` |
| --- | ---: | ---: | ---: | ---: | --- |
| `packages/cezar/src/core/session-containment.ts` | 941 | 1,088 | 967 | +26 | `true` |
| `packages/cezar/src/core/session-process.ts` | 959 | 1,104 | 983 | +24 | `true` |
| `packages/cezar/src/worker-scope/worker-scopes.ts` → `packages/cezar/src/task-scope/task-scopes.ts` (S2) | 729 | 842 | 721 | −8 | `true` |
| `packages/cezar/src/worker-scope/scope.ts` → `packages/cezar/src/task-scope/scope.ts` (S2) | 729 | 842 | 721 | −8 | `true` |
| `packages/cezar/src/delegation/workspace.ts` → `packages/cezar/src/workspaces/workspace.ts` (S1) | 707 | 841 | 720 | +13 | `true` |
| `packages/cezar/src/delegation/workspace-kinds.ts` | 678 | 702 | 581 | −97 | `true` |
| `packages/cezar/src/delegation/workspace-record.ts` → `packages/cezar/src/workspaces/workspace-record.ts` (S1) | 707 | 846 | 725 | +18 | `true` |
| `packages/cezar/src/delegation/workspace-removal.ts` → `packages/cezar/src/workspaces/workspace-removal.ts` (S1) | 694 | 841 | 720 | +26 | `true` |
| `packages/cezar/src/delegation/worktree-teardown.ts` → `packages/cezar/src/workspaces/worktree-teardown.ts` (S1) | 674 | 736 | 615 | −59 | `true` |
| `packages/cezar/src/delegation/worker-cleanup.ts` | 66 | 190 | 69 | +3 | `true` |
| `packages/cezar/src/delegation/worker-executions.ts` | 704 | 835 | 714 | +10 | `true` |
| `packages/cezar/src/delegation/scratch-cleanup.ts` → `packages/cezar/src/runs/scratch-cleanup.ts` (S2) | 425 | 546 | 425 | 0 | `true` |
| `packages/cezar/src/git-worktree.ts` | 731 | 863 | 742 | +11 | `true` |
| `packages/cezar/src/git-worktree-release.ts` | 572 | 722 | 601 | +29 | `true` |
| `packages/cezar/src/runs/retention.ts` | 571 | 701 | 580 | +9 | `true` |
| `packages/cezar/src/runs/run-retention.ts` | 703 | 835 | 714 | +11 | `true` |
| `packages/cezar/src/workflows/run/task-execution-ended.ts` | 733 | 865 | 744 | +11 | `true` |
| `packages/cezar/src/server/runs-routes.ts` | 177 | 303 | 182 | +5 | `true` |
| `packages/cezar/src/server/run-checkout.ts` | 178 | 304 | 183 | +5 | `true` |
| `packages/cezar/src/workspaces/task-removal.ts` | — | 715 | 594 | new (S3) | `true` |
| `packages/cezar/src/runs/task-workspace.ts` | — | 849 | 728 | new (S1) | `true` |
| `packages/cezar/src/runs/task-executions.ts` | — | 835 | 714 | new (S2) | `true` |

Squeal rule-5 selection counts for E5 (`squeal status <path> --json`, stdout
`.selection.testFiles | length` and `.selection.complete`; all 30 rows `complete: true`; measured
on S7 code commit `9d6c17e0d` based on `main` `816a47c54`; each after total includes `121` `/e2e/`
browser specs vs `118` at the `0f5e58dd5` baseline; S7 alone drops `delegation/conversations.ts` by
`−51` from `852` / `731` non-e2e on `816a47c54`):

| File (`0f5e58dd5` → `9d6c17e0d`) | Baseline non-e2e (`0f5e58dd5`) | After total (`9d6c17e0d`) | After non-e2e | Non-e2e delta | `complete` |
| --- | ---: | ---: | ---: | ---: | --- |
| `packages/contract/src/runs.ts` | 1,124 | 1,302 | 1,181 | +57 | `true` |
| `packages/contract/src/delegation.ts` | 1,287 | 1,498 | 1,377 | +90 | `true` |
| `packages/contract/src/agent-input.ts` | 1,300 | 1,510 | 1,389 | +89 | `true` |
| `packages/cezar/src/runs/task-rights.ts` | 784 | 978 | 857 | +73 | `true` |
| `packages/cezar/src/runs/supervised.ts` | 728 | 939 | 818 | +90 | `true` |
| `packages/cezar/src/runs/run-decode.ts` | 750 | 892 | 771 | +21 | `true` |
| `packages/cezar/src/delegation/execution-identity.ts` → `packages/cezar/src/core/execution-identity.ts` (S2) | 757 | 893 | 772 | +15 | `true` |
| `packages/cezar/src/delegation/execution-settings.ts` → `packages/cezar/src/workflows/run/execution-settings.ts` (S2) | 490 | 623 | 502 | +12 | `true` |
| `packages/cezar/src/delegation/effort.ts` → `packages/cezar/src/core/effort.ts` (S2) | 640 | 810 | 689 | +49 | `true` |
| `packages/cezar/src/delegation/provision.ts` | 121 | 565 | 444 | +323 | `true` |
| `packages/cezar/src/delegation/credentials.ts` → `packages/cezar/src/core/session-credentials.ts` (S3) | 461 | 655 | 534 | +73 | `true` |
| `packages/cezar/src/delegation/transport.ts` → `packages/cezar/src/core/session-transport.ts` (S3) | 100 | 650 | 529 | +429 | `true` |
| `packages/cezar/src/delegation/readiness.ts` → `packages/cezar/src/workflows/run/supervisor-readiness.ts` (S4) | 484 | 802 | 681 | +197 | `true` |
| `packages/cezar/src/delegation/questions.ts` | 635 | 802 | 681 | +46 | `true` |
| `packages/cezar/src/delegation/park-notice.ts` → `packages/cezar/src/workflows/run/supervisor-notices.ts` (S6) | 435 | 605 | 484 | +49 | `true` |
| `packages/cezar/src/delegation/conversations.ts` | 633 | 801 | 680 | +47 (S7: −51) | `true` |
| `packages/cezar/src/workflows/question-routing.ts` | 438 | 611 | 490 | +52 | `true` |
| `packages/cezar/src/workflows/completion-policy.ts` | 486 | 615 | 494 | +8 | `true` |
| `packages/cezar/src/workflows/run/worker-questions.ts` | 437 | 610 | 489 | +52 | `true` |
| `packages/cezar/src/workflows/run/completion-gate.ts` | 481 | 616 | 495 | +14 | `true` |
| `packages/cezar/src/workflows/run/family-reconciler.ts` | 428 | 562 | 441 | +13 | `true` |
| `packages/cezar/src/workflows/run/input-delivery.ts` | 475 | 610 | 489 | +14 | `true` |
| `packages/cezar/src/workflows/run/session-events.ts` | 431 | 565 | 444 | +13 | `true` |
| `packages/cezar/src/workflows/run/compose.ts` | 425 | 559 | 438 | +13 | `true` |
| `packages/cezar/src/server/run-relationships.ts` | 179 | 304 | 183 | +4 | `true` |
| `packages/web/src/routes/task-thread/ask-card.tsx` | 52 | 178 | 57 | +5 | `true` |
| `packages/web/src/routes/task-thread/run-relationships.tsx` | 48 | 175 | 54 | +6 | `true` |
| `packages/cezar/src/core/completion-obligation-registry.ts` | — | 872 | 751 | new (S4) | `true` |
| `packages/cezar/src/delegation/completion-obligations.ts` | — | 777 | 656 | new (S4) | `true` |
| `packages/cezar/src/delegation/conversation-reconciler.ts` | — | 553 | 432 | new (S7) | `true` |

Squeal rule-5 selection counts for E6 (`squeal status <path> --wait 60000 --json`, stdout
`.selection.testFiles | length` and `.selection.complete`; all 24 rows `complete: true`; measured
on `main` `b85fc16e2` after S1–S6 merged — S7 edits docs, ADRs, and specs only; each after total
includes `124` `/e2e/` browser specs vs `118` at the `5cd550ed1` baseline; moved routes, service,
CLIs, ledger, and request-wait modules dropped `−38%` to `−80%` in unit-test selection, while the
`delegation/provision.ts` splits dropped `−9%` to `−17%` on `features/workers/` and grew `+4` /
`+13` on `features/conversations/` versus `5cd550ed1`):

| File (`5cd550ed1` → `b85fc16e2`) | Baseline unit (`5cd550ed1`) | After total (`b85fc16e2`) | After unit (non-e2e) | Unit delta | `complete` |
| --- | ---: | ---: | ---: | ---: | --- |
| `delegation/routes.ts` → `features/conversations/routes.ts` (S5) | 267 | 252 | 128 | −139 (−52%) | `true` |
| `delegation/service.ts` → `features/conversations/service.ts` (S5) | 455 | 252 | 128 | −327 (−72%) | `true` |
| `delegation/cli.ts` → `features/workers/cli.ts` (S5 split) | 182 | 215 | 91 | −91 (−50%) | `true` |
| `delegation/cli.ts` → `features/conversations/cli.ts` (S5 split) | 182 | 237 | 113 | −69 (−38%) | `true` |
| `delegation/policy.ts` → deleted in S5 (`core/task-actor-policy.ts`) | 461 | 609 | 485 | +24 (core) | `true` |
| `delegation/provision.ts` → `features/workers/index.ts` (S5 split) | 123 | 236 | 112 | −11 (−9%) | `true` |
| `delegation/provision.ts` → `features/workers/task-spawn.ts` (S5 split) | 123 | 231 | 107 | −16 (−13%) | `true` |
| `delegation/provision.ts` → `features/workers/launch-part.ts` (S5 split) | 123 | 226 | 102 | −21 (−17%) | `true` |
| `delegation/provision.ts` → `features/conversations/index.ts` (S5 split) | 123 | 260 | 136 | +13 | `true` |
| `delegation/provision.ts` → `features/conversations/launch-part.ts` (S5 split) | 123 | 251 | 127 | +4 | `true` |
| `delegation/provision.ts` → `core/session-controller.ts` (S1/S5, core) | 123 | 448 | 324 | +201 (core) | `true` |
| `delegation/conversations.ts` → `features/conversations/conversations.ts` (S5) | 635 | 267 | 143 | −492 (−77%) | `true` |
| `delegation/request-wait-kind.ts` → `features/conversations/request-wait-kind.ts` (S5) | 646 | 255 | 131 | −515 (−80%) | `true` |
| `runs/task-rights.ts` | 836 | 977 | 853 | +17 | `true` |
| `task-cli/operations.ts` | 111 | 409 | 285 | +174 | `true` |
| `task-cli/cli.ts` | 110 | 360 | 236 | +126 | `true` |
| `task-cli/task-tools.ts` | — | 388 | 264 | new (S4) | `true` |
| `features/mcp/tools.ts` | 37 | 163 | 39 | +2 | `true` |
| `features/mcp/http.ts` | 34 | 159 | 35 | +1 | `true` |
| `ci-wait/tool-catalog.ts` | 605 | 745 | 621 | +16 | `true` |
| `ci-wait/controller.ts` | 441 | 576 | 452 | +11 | `true` |
| `server/runs-routes.ts` | 180 | 578 | 454 | +274 | `true` |
| `server/server.ts` | 187 | 316 | 192 | +5 | `true` |
| `features/jobs/command.ts` (folder floor) | 48 | 173 | 49 | +1 | `true` |

## Evidence

A review of the code at `6eedefca9` on 2026-11-16 rated each seam. Counts are from that commit;
the counts of importers and callers come from text search and are approximate. The count of test
files is what Squeal reported in a worktree at that commit; the commit alone cannot repeat it.

| Seam | State then | Step |
| --- | --- | --- |
| Workflow YAML files | Found in folders with no setup; two step kinds, chosen by one `if` | 3 |
| WebSocket topics | `registerTopic` in `server/ws.ts` is a real registry, for core code only | 5 |
| Boundary checks | Decision records, structural lint and shrink-only baselines hold a line once drawn | 0 |
| Runners | One `AgentRunner` contract and an injected factory; the runner list closed in about 20 places | 1 |
| Agent tools | A lookup table; a new tool touched about 6 places | 3 |
| Wait kinds | One engine over a typed table of seven kinds; the kinds a closed union in the contract | 3 |
| CLI commands | 20 commands behind two `switch` statements, one handler shape | 3 |
| Forge | A `ForgeDriver` interface; 9 files called `gh` without it | 5 |
| Run lifecycle | `RunStore` emitted 4 untyped events (`run`, `deleted`, `event`, `closed`) to about 12 listeners | 2 |
| Run store | One class of 3,393 lines and 198 methods. Squeal reported that at least 838 of the 1,893 test files it covered load `runs/store.ts` | 2 |
| HTTP API | `server/server.ts` built every route in 4,990 lines; the typed client is computed from it | 5 |
| Cockpit | 84,000 lines with no place for outside UI | 6 |
| Trust | No rule for when outside code may run | 4 |

The service had 118,000 lines of non-test source at that commit.

On 2026-11-18 at `1e22453b1`, `layer-import.baseline.json` holds 139 entries for 140 imports:
127 from core into features and 13 from core into runners.

An audit at `2d06ed70c` on 2026-11-19 (Squawk task `0a6c5807`) weighted Squeal's current
selection for each file by the commits that touched the file on `main` in 90 days. The files
that `workflows/run.ts` imports, directly or through other files, hold 59% of that weighted
total, because 564 test files build a full `RunManager`. Across the 1,702 test files with a
record of the modules they loaded, the tests loaded 97% of the code files Squeal selects for
them. After the
[ADR 0053](../../docs/adr/0053-keep-runmanager-a-facade-over-run-modules.md) split, the median
`workflows/run/` module still selects 591 test files. Removing every core import of a feature
that `layer-import.baseline.json` lists would cut the total by about 4%. Rule 5 exists for this
reason.

## Open decisions

The owner decides each of these in the spec of the step that needs it.

| Decision | Needed by | Effect |
| --- | --- | --- |
| Who writes plugins: only this team, or other people | Step 4 | Decided on 2026-12-24: other people too. The marketplace lists third-party plugins (hearsay-tools/squawk#5836, [ADR 0092](../../docs/adr/0092-install-plugins-from-the-cockpit.md)). The other answer ended the plan after step 3 plus step 5 inside the repository, with no loader, trust gate or API promise |
| Do plugins run inside the Squawk process or in a child process | Step 4 | Decided on 2026-11-24: inside the Squawk process, with all of Squawk's permissions and logins ([ADR 0070](../../docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md)). An installed package also needs the operator's confirmation and a digest check at boot ([ADR 0087](../../docs/adr/0087-installable-plugins.md)) |
| Is the cockpit part of the core | Step 6 | Decided on 2026-11-26: the shell and the basics are core, and feature views move to their plugins in step 6. Refined on 2026-12-15: step 6 starts with items that a plugin describes as data (hearsay-tools/squawk#5382), and a rich screen moves as a component on a cockpit UI kit (owner, 2026-12-15; hearsay-tools/squawk#5397). The other answer made the core `hsq run` and the API, with the cockpit as the largest built-in plugin |
| Which shape comes next after the MCP server: a view over several Squawk hosts, an execution host, or both | Remote execution | Decided on 2026-11-30: a view over several Squawk servers. It needs no change to the run engine. The execution host is not planned ([spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-30-multi-host-cockpit.md)) |
| How the cockpit reaches another host, and who may add one | Remote execution | Decided on 2026-11-30: the cockpit's own server forwards the calls through an SSH tunnel, and adding a host needs the settings-administration right of ADR 0055 |
| What a task does while its host is unreachable | Remote execution | Decided on 2026-11-30: it continues to run on its host, whose server holds the run engine. The cockpit marks the host offline |
| Where the agent logins live for a remote task | Remote execution | Decided on 2026-11-30: on the host that runs the task. Nothing is copied from the cockpit's machine |
| Do workers stay one unit beside the core | Task supervision | Decided on 2026-11-30: no. The supervisor relation is the core primitive, and `feature:workers` becomes two thin features ([spec](2026-11-30-task-supervision-primitives.md)). That spec lists the decisions its epics still take |

## Not planned

- A rewrite. The runners hold learned behavior about each CLI, and the tests and decision
  records protect it.
- A plugin API designed before a feature uses it.
- UI plugins before steps 1 to 5.
- Storage as a plugin.
- A model loop inside Squawk.

## Plan

This file is a design record. It changes when a step is filed, finishes or is dropped, and when
the owner settles an open decision.

To prepare a step:

1. Measure again on current `main`. The code moves between steps: part of step 1 was done by
   epic hearsay-tools/squawk#3642 before the step 1 issue was written.
2. File the step. A step that fits one pull request is a task. A step that needs several is an
   epic whose first deliverable is a spec and a plan, with one child issue for each slice.
3. Link the issue in the steps table above.
4. Before a step moves a file, read
   [packages.md § Moving a source file](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/docs/areas/packages.md#moving-a-source-file).

## Case tables

No case table applies: this roadmap changes no behavior. Each step's spec carries the tables
that its own changes need.
