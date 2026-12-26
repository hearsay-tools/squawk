# Agent runner protocol

Normative runner contract lives in code (`packages/cezar/src/core/runner-definition.ts`, `packages/cezar/src/core/agent-runner.ts`, `packages/cezar/src/core/ui-events.ts`, `.ai/specs/2026-09-04-harness-parity-matrix.md`).

## Task reference markers

The main agent can declare the task subject in its own message text. Put each marker on a
separate line outside code fences. Use `HSQ:PR=42` for a pull request, `HSQ:ISSUE=17` for an
issue and `HSQ:TITLE=updating docs` for a short title (at most 40 characters). Declare each
pull request the task opens. The last declaration selects the current pull request.

Runners must keep marker lines intact in text events. Squawk reads declarations from the
whole turn, never from tool output. Saved transcripts can still contain `CEZ:` markers.
Those markers do not declare references in new turns.

## Adding a new runner

A runner is one definition in its own folder, which one call registers
([ADR 0067](docs/adr/0067-register-each-runner-as-one-definition.md)). It is either built in or an
outside plugin that nobody here has to merge ([Outside runners](docs/plugins.md#outside-runners)).
Before you write a built-in runner, open an issue.

Run the guard tests of the new runner while you work: the runner's own tests, and the tests that
read the runner list directly or through one test kit. CI also runs the tests that drive the engine
with every runner (`core/every-runner.testkit.ts`); they are too slow for this list.

```bash
node scripts/runner-guard-tests.mjs <id>                                              # without Squeal
squeal status --wait 60000 $(node scripts/runner-guard-tests.mjs <id> --list)         # with Squeal
```

A new built-in runner changes these places:

- **Its folder**, `packages/cezar/src/runners/<id>/`: the plugin entry `index.ts`, the definition
  and its data files, the adapter, the mapper, the catalogs, any runner-owned product `.mjs`
  assets (extensions or plugins the agent CLI loads), the test data files, the fixtures and
  every test of the runner, parity files included. No backend-specific type leaves it. The entry
  default-exports a setup that calls `api.registerRunner(<id>Runner)` and declares
  `export const displayOrder = <integer>;` on one line; boot loads every folder with an entry
  through the plugin loader in that order (`plugin/bundled-runners.ts`), so no roster file
  changes. The folder must stay **self-contained** ([ADR 0071](docs/adr/0071-keep-runner-folders-self-contained.md)):
  non-test files import only `node:*` built-ins, files inside the folder, and
  `@hearsay-tools/squawk/plugin` (plus its subpaths, including `z` re-exported from the main
  entry). Product `.mjs` assets resolve via `new URL('./…', import.meta.url)` inside the folder,
  are copied into `dist/runners/<id>/` by `packages/cezar/scripts/copy-runner-assets.mjs` in
  `postbuild` (checked by `check:pack`), and import Squawk's tool client from `HSQ_TOOL_CLIENT`
  (`CEZ_TOOL_CLIENT` fallback) when running in an agent CLI process. `cez/runner-folder-escape`
  and `packages/cezar/test/e2e/runner-copy-out.test.ts` guard self-containment.
- **Its mock scripts** in `packages/cezar/scripts/`: the mock script and its mock data files (such
  as the skill captures in `mock-skill-data/<id>.mjs`). They stay in
  `scripts/` because the mock helpers and parity tests share them; the definition's `mock` part
  names the mock script, and runner dry-run code resolves it through `nativeMockPath(mock)` from
  `@hearsay-tools/squawk/plugin/runtime` instead of building a path into `scripts/`. Product
  scripts that the real agent CLI loads live inside the runner's own folder, not in `scripts/`.
- **Files outside those two places**, for every runner:
  - `.env.example` and the table in `docs/configuration.md`: a row for the CLI override
    `HSQ_<ID>_BIN`;
  - `packages/cezar/src/lint/runner-folder-escape/<id>.baseline.json`, with `{ "entries": [] }`;
  - a `replies.<id>` entry in `skillListFixtures` (`packages/cezar/scripts/mock-skill-fixtures.mjs`),
    which writes a test's skills into the shape of this runner's reply.
- **Files outside those two places**, only when the condition holds:
  - the runner is the first to exempt a parity row (`SL1` excepted): the row id in `EXEMPT_ROWS`
    (`packages/cezar/src/core/parity-classes.testkit.ts`);
  - the runner is the first to declare a value of a turn-path fact (a key of `TURN_PATH_FACTS`): a
    unit test of the shared code for that value, in `FACT_VALUE_TESTS` (the same file). That table
    is keyed by value, not by runner;
  - the CLI wires its MCP servers, or names the caller of a tool call, in a new way: its branch in
    `packages/cezar/scripts/mock-ci-tool.mjs` (`mcpServerOf`, `CALLERS`, and `probeSubagentTool` when
    the runner's own hook refuses a subagent's `squawk_done`). Parity row U6n checks it;
  - the mock's native question reply reads `mock:resume-cezar-done`: the mock's entry in
    `FILE_NATIVE_TOKENS` (`packages/cezar/src/lint/mock-scenario-boundary.ts`).

**Share code, do not copy it.** CI's clone gate fails a pull request that copies code from another
runner's folder or mock ([Clone comparison](docs/sdlc/ci.md#clone-comparison)); `npm run prepr` runs
the same gate. Build on the runner kit that `@hearsay-tools/squawk/plugin` and its subpaths export:
a CLI that speaks the Agent Client Protocol uses `@hearsay-tools/squawk/plugin/acp`
([its entries](docs/plugins.md#stable-and-unstable-entries)). When the kit lacks something
that another runner already has, add it to the kit in the same pull request and use it from both.

What a new runner's folder holds:

- `definition.ts` and the data file of each definition part (`core/runner-definition.ts` lists
  the parts). This includes the `accounts` part's home slot and `homeDir()`, the native files that
  the `configFiles` part lists (a shared file such as the project `AGENTS.md` is read by every
  runner that lists it), the `cli` part's `openTarget`, and the `mock` part's
  `parityExemptions`, `scenarioEnv`, `sessionStore`, `selfSettledApprovalEcho` and
  `missingSession`;
- `session-wire.testkit.ts`, which says how the mock's recorded wire shows a session, a turn, its
  effort, prompts, steers, the system prompt and skill triggers, and `ui-mapper-row.testkit.ts`,
  the runner's row of the mapper robustness test, and its thin wrappers:
  `ui-mapper-robustness.test.ts` calls `describeUiMapperRobustness('<id>', "hostile", uiMapperRow)`;
  `ui-mapper-robustness-mutations-<part>.test.ts` calls the same shared testkit for each
  numeric part returned by `robustnessParts('<id>')`: up to four groups, capped by fixture
  count. They split the sorted fixtures by index modulo the number of groups. Each wrapper imports
  its row with `import { uiMapperRow } from './ui-mapper-row.testkit.ts';`;
- `__fixtures__/golden.json`, the runner's own expected values for tests outside its code (the
  keys are in `core/runner-golden.testkit.ts`), and the golden wire fixtures;
- `__fixtures__/skill-list.json` (the CLI's reply that lists its skills) and `__fixtures__/skill-trigger.json` (the frames of a turn that starts a skill). Capture
  both from the real CLI, with a repo skill `probe-project`, one user skill and one plugin skill;
  label a frame that you constructed. `packages/cezar/scripts/mock-skill-data/<id>.mjs` holds the
  same values, and the tests compare them. A CLI that has no plugin skills exempts the parity row
  `SL1`;
- the per-runner parity files (`harness-<id>-*`, `waits-<id>-*`, `automation-tools-<id>-*`,
  `runner-skill-trigger-<id>-*`, `session-brief-<id>-*`).

The guard tests read these from the folder, and most failures name the missing piece. The parity
test kits branch on a runner's declared facts and data in the cells that hearsay-tools/squawk#3997
migrated; the cells that still branch on a runner id (D1, R35) are hearsay-tools/squawk#3998.
`.ai/scripts/simulate-sixth-runner.mjs` proves the list in a scratch clone, and its header gives the
exit check. Its default mode adds an incomplete runner in its folder and its mock script: the
typecheck passes, and the printed test files fail for what the runner lacks. Most failures name the
missing piece; a few show only its effect. `--complete` copies a real runner's folder and scripts
under a new id: the typecheck passes, and the printed test files fail only for the two entries that
the copy lacks in shared mock files: `core/mock-skill-list.test.ts` (`skillListFixtures`) and row
U6n of the runner's waits parity (`mock-ci-tool.mjs`).
An outside runner
is a host plugin in `<config>/plugins/<name>/`: a plain-JS `index.mjs` or `index.js` whose setup
calls `api.registerRunner(...)` and which imports only `node:*`, files inside its own folder, and
`@hearsay-tools/squawk/plugin` (plus its subpaths, including `z` and `nativeMockPath`). Scripts
loaded by an agent CLI live inside the plugin folder and import Squawk's tool client from
`HSQ_TOOL_CLIENT` (`CEZ_TOOL_CLIENT` fallback). It runs in-process with all of Squawk's permissions
and logins, and the runner kit's subpaths are unstable
([stable and unstable entries](docs/plugins.md#stable-and-unstable-entries))
([ADR 0070](docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md),
[ADR 0071](docs/adr/0071-keep-runner-folders-self-contained.md),
[Plugins](docs/plugins.md)); `plugin/__fixtures__/external-runner/` is the example. `runners/fixture/` is the smallest example: its
test registers it, runs a task and runs the parity kit on it. The items below say what goes in
the folder, and the rules that the guards do not force, or force only in part. The item numbers
are stable.

1. **Runner** — `<id>-runner.ts` implements `AgentRunner` / `AgentSession`. Declare its spec
   support (`spec-support.ts`) and its facts (`facts.ts`) from what the wire does, not from a
   similar runner. Probe mid-turn input live for `inputDelivery`. Probe a resumed session for
   `systemPromptOnResume`; when you cannot, declare `resent`. Probe a resume of a session that
   does not exist for `missingSessionOnResume`: `replaced` when the adapter opens a fresh session
   in its place, `fails` when the launch fails. A wire that can raise a
   permission request after its turn ended declares `nativePermission: 'after-turn'` and
   implements `AgentSession.endWhenQuiet`; the late-permission parity cells check both. Probe
   what a native subagent's tool call sends that the session's own call does not, and implement
   `AgentSession.isSubagentToolCall` from it, so a subagent cannot finish the task; parity row U6n
   checks it. Use
   `prependSystemPrompt` when the backend has no system-prompt channel. For a fork of an
   existing runner's wire, read the fork's own protocol documents for the turn boundary, the
   session id and the tool flags before you copy code.
2. **Definition** — `definition.ts` exports one `defineRunner` value. It imports only types and
   data: the adapter, the catalogs, the login parser and the model settings reader load through
   its `load*()` functions. The adapter imports the runner's data files, never `definition.ts`.
   The parts are in `core/runner-definition.ts`.
   A runner id is an open string; the server checks a request's id against the registry.
3. **Detection** — the `detection` part (`detection.ts`): the PATH name, the `*_BIN` override,
   what dry-run reports and the hints. Core runs the probe. An absent CLI never fails the boot.
4. **Mapper** — `<id>-ui-mapper.ts` emits the v2 stream (`core/ui-events.ts`).
5. **v1 alongside v2** — emit v2 through `SessionOptions.onUiEvent` and keep the v1 stream.
6. **Golden fixtures** — `__fixtures__/` in the folder: `<name>.ndjson` is the backend's wire
   output and `<name>.expected.json` is the exact `UiEvent[]` that the mapper must produce. Take
   every fixture from the upstream wire (a live capture, or the upstream schema or source); never
   encode a shape that you assume. Cite the upstream source and version in the folder's
   `README.md`, label each constructed frame as constructed, and say what you could not run live.
   Cover every capability of `core/ui-parity.test.ts` that the wire supports. `__fixtures__/golden.json` holds the values that tests outside the
   runner pin (`core/runner-golden.testkit.ts` lists them).
7. **Parity** — every row of `core/ui-parity.test.ts` passes or carries a named exemption. A wire gap of this runner is an
   entry in its `mock.parityExemptions`: the criterion, its kind and the wire reason, never "not
   implemented yet".
8. **Harness parity** — the `mock` part (`mock.ts`) names the mock script, its `*_BIN` variable,
   the prompt for each scenario it runs and its `askResumeCases`. Resolve `mock.script` at
   dry-run time through `nativeMockPath(mock)` (`@hearsay-tools/squawk/plugin/runtime`). Make the
   mock a wire encoder
   over `packages/cezar/scripts/mock-scenario.mjs`; the lint rule `cez/mock-scenario-boundary` fails a
   built-in mock that does not import it. That module owns scenario selection and scripts; the
   mock emits the backend's native frames. The per-runner parity files
   (`harness-<id>-<part>-parity.test.ts`, `waits-<id>-<part>-parity.test.ts`) each register only
   this runner and pass its definition to the kit.
   Choose the ask path: `squawk_ask` alone, or also a native bridge onto `ask.requested`. A
   native bridge keeps its pending request in the session and routes the next human answer
   back through it. A parked native ask idle-closes like a `squawk_ask` park; the close drops
   the pending request, and the answer opens the reopened session as its first message
   (hearsay-tools/squawk#2701, parity R129). It answers a malformed native request with an error and never leaves
   the turn blocked. Each native ask kind that a human can answer needs an entry in
   `askResumeCases`. Prove the Squawk tools before the
   runner ships: the parity rows list and call the tools through the native mock wire and the
   real bundled adapter or extension, on fresh, Continue and recovery paths. An argv or
   configuration snapshot is not transport proof. Record the installed interface and version
   that you checked in the runner's fixture `README.md`.
   Shared parity cells select a runner from its declared facts, mock metadata and wire reader rather than its id (`hearsay-tools/squawk#3998`):
   - `facts.ts`: `transport` (`http` selects S25, F7, R44/R45, server-fatal diagnostics, durable-input owned cells, restricted-session checks and HTTP delivery-control cells), `turnStart` (`on-wire` selects F11; `on-write` vs later drives S37), `inputDelivery` (S12, S36, S40/S41, H2, I1/I2), `systemPromptOnResume` (S42, R53–R56, `freshSession`), `missingSessionOnResume` (the missing-session and slash-command cells of `session-brief-<id>-*`), `nativeAsk` (S11, R4, A9, U7h), `nativePermission` (P1–P8), `nativeSubagents` (`waits-subagents`), `childWork` (S9, R12, R15), `hookEvents` (R77, UI2), `humanPromptHold` (`humanPromptReadReleases`), `shutdownDescendants` (S27–S31), `nativeTimerTool` (U7).
   - `mock.ts`: `sessionStore` (seeds known sessions on resume, drives `lostSession` and HTTP restricted-session cells), `resumeSessionId` (pins the mock's resumed session id in S14/S42/S44), `defaultToolsBypassAllowlist` (adds the `step-default`/`empty` tool-admission cells in R35 and U0), `implicitAutoResume` (runs S21 live), `promptResponseEndsTurn` (ACP turn-completion ACK behavior), `toolGrantObservation` (`permission-policy` probe mode), `nativeAskScenario` (scenario for S11).
   - `session-wire.testkit.ts`: `resumed`, `freshSessions`, `started`, `prompts`, `systemPrompts`, `skillTriggers`, `expectSkillTrigger`, `expectCiWire`, `expectSquawkToolAdmission`, and `expectGovernedWire` (required when not exempt from D1).
9. **Plumbing** — the `configFiles` part (`config-files.ts`) holds the native files that
   Settings → Agent config shows and the runner's `agentConfig` pane. The `cli` part's
   `openTarget` is the runner's "Open in" menu entry (label and icon key); the menu takes the
   binary and its `*_BIN` override from the `detection` part. The `display` part
   (`display.ts`) holds the names, the icon key, the install hint, the login command and the
   account folder example. `GET /api/v1/runners` sends both with the `models.suggested` presets,
   so the cockpit needs no edit. Keep every change additive, so that old run records still
   parse.
10. **Model selection** — the `models` part (`models.ts`): `suggested`, `known`, `retired` and
    the `idMap`, and `models.loadSettings()` for the native default model. A CLI whose account
    bills model groups from separate quotas sets `quotaPool(model)`, so a usage-limit hold
    closes only that pool.
    `core/model-identity.test.ts` holds the rules of the id map.
11. **Host model discovery** — ships in the runner's PR: `<id>-model-catalog.ts` exports
    `discover<Id>Models`, and `loadModelCatalog()` imports it. `model-discovery-guard.test.ts`
    forces the module, the export and the catalog entry for every bundled runner id, or an
    exemption with the wire reason. It does not force these rules. The adapter calls the CLI's own model-listing surface under the runner's child
    environment, with bounds, and throws when it cannot read the model list. It never reads
    the CLI's config or cache files and never runs a model turn. `server/models-api.test.ts`
    holds what a failure may report.
12. **Credentials** — the `env` part (`env.ts`) lists an allow-list prefix for every provider
    that the runner's model ids can name. `buildChildEnv` reads it through the registry. Never
    widen another runner's entry.
13. **Live acceptance before merge** — before a new runner's PR merges, run tasks on the real
    CLI. Mock parity checks only our reading of the wire; it cannot catch a wrong reading
    (hearsay-tools/squawk#4011 merged green, and a live run then found 12 defects). The shipped
    test env (`.ai/scripts/test-env-up.sh`) pins the mock, so do not use it here.
    - **Isolate.** Build the PR head (`npm run build`). Make an empty folder and set
      `HSQ_HOME` to it. Unset every other ambient `HSQ_*` and `CEZ_*` variable, the
      `*_DRY_RUN` pair included. Make a scratch repository (`git init`, one commit) and start the
      built CLI there: `node <checkout>/packages/cezar/dist/hsq.js --port <free port> --no-open`.
      `GET /api/v1/projects` must list only the scratch repository. The runner uses its normal
      CLI login.
    - **Run.** `hsq task --url <cockpit> start --runner <id> --model <explicit full model id>
      --task-file <prompt file>` with a prompt that prints `pwd`, commits one file and ends with
      `squawk_done`. Pass `--url <cockpit>` to every later `hsq task` command too: after the
      scrub, discovery probes only ports 4321–4370.
    - **Check.** (a) The printed `pwd` is the `worktreePath` of `hsq task status <id> --full`, not
      `.ai/squawk/runs` or the checkout. (b) The task settles through a `squawk_done` call in
      `hsq task log`, so the Squawk tools are reachable. (c) Start a second task whose prompt
      runs `sh -c 'sleep 299.7; true'` as one foreground shell call, not in the background and
      not through `hsq job`: a job outlives its task by design, and some CLIs refuse a bare
      `sleep`. List the cockpit server's descendant processes before the task starts, and again
      once `pgrep -a -x sleep` lists `sleep 299.7` (`pgrep -f` also matches the shell that runs
      the check). The new ones are the task's: the runner CLI, its tool processes, the shell
      and the `sleep`. `hsq task stop` the task; every one of them must then be gone. (d)
      `git -C <worktree> status --porcelain` is empty, and the branch holds only the prompt's
      commit: no runner or skill file and no autosave commit.
    - **Record** the commands, the runner CLI version (`<bin> --version`), the model id and each
      check's result in the PR body. A PR without this record needs owner review and does not
      auto-merge.

A wire gap needs owner review and a named exemption: never skip the row silently, widen a
permission, or fall back to a marker or to model polling. A missing implementation is never a
wire gap. The shared exemption rows, which select runners by facts or span every runner but one,
stay in the parity kit (`core/harness-parity.test.ts`); a new runner adds no row there.

<a id="10a-removing-a-runner"></a>

## Removing a runner

Append `<id>` to `REMOVED_RUNNER_IDS` (in `legacy-run-rows.ts`) so queued and saved runs for that runner retire cleanly, and run `node scripts/readers.mjs --runner <id>` to inspect every reader. Pinned readers (`scripts/readers.test.mjs`):
- `packages/cezar/src/core/execution-identity.ts`
- `packages/cezar/src/runs/legacy-run-rows.ts`
- `packages/cezar/src/runs/run-decode.ts`
- `packages/cezar/src/runs/run-summary-page.ts`
- `packages/cezar/src/runs/task-result-snapshot-io.ts`
- `packages/cezar/src/server/runs-routes.ts`
- `packages/cezar/src/workflows/continuation-admission.ts`
- `packages/cezar/src/workflows/execution-account.ts`
- `packages/cezar/src/workflows/run-scheduling.ts`
- `packages/cezar/src/workflows/run.ts`
- `packages/cezar/src/workflows/run/launch-read-resolver.ts`
- `packages/cezar/src/workflows/run/run-control.ts`
- `packages/cezar/src/workflows/run/run-line.ts`
- `packages/contract/src/run-predicates.ts`
- `packages/contract/src/runs.ts`
- `packages/web/src/routes/task-thread/continuation-provider.ts`
- `packages/web/src/routes/task-thread/run-actions.ts`
- `packages/web/src/routes/task-thread/run-agent-identity.ts`
- `packages/web/src/routes/task-thread/task-thread.tsx`
