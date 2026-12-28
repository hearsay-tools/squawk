# Copilot CLI 1.0.129 over ACP

**Choose ACP over stdio, one CLI process per task.** On Linux x64 on 2026-12-28,
Copilot could stop and reload a session, ask questions, gate tools and use personal
skills without a new dependency. Queue new messages at the turn boundary. A second
ordinary prompt **cancels** the first. This is a transport decision for
hearsay-tools/squawk#5970, not an adapter or a claim of parity with the terminal.

[GitHub calls ACP a public preview](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server).
[T3 Code's SDK integration](https://github.com/pingdotgg/t3code/pull/64534) also needs
fork, rewind, plan limits and custom agent selection. Squawk's runner contract does
not require those. The settings probes below show some native settings work, not
that every user or enterprise policy carries over. Reconsider the SDK if Squawk
needs non-interrupting steering or reliable child attribution beyond this wire.

The SDK alternative is `@microsoft/copilot-sdk`, not the old GitHub package.
`npm view <package>@<version> dependencies optionalDependencies dist.unpackedSize`
reports 5,519,363 bytes for 2.0.16, plus 1,761,129 for its required `koffi@3.3.8`
and 2,391,103 for the optional platform binary `@koromix/koffi-linux-x64@3.3.8`.
That is 9.67 MB unpacked on this platform before zod, lossless-json and vscode-jsonrpc.
Native binary availability and install policy would matter for every plugin host.
ACP needs only the user's CLI. Neither option belongs in core as a new dependency.

## What the recordings show

Names below refer to [the NDJSON fixtures](./copilot-fixtures/). Rows with `frame`
are JSON-RPC messages. `t` is seconds since process start. Rows without `frame`
record launch arguments and eventual exit, or independent file checks.

- **Sign-in and Continue.** `signed-out` advertises `copilot-login` and terminal
  `copilot login`; `session/new` returns `-32000 Authentication required`. Sign in
  outside the wire. In `resume`, Stop sends `session/cancel` during a tool call;
  prompt 4 returns `cancelled`. A new process uses `session/load` with the original
  id and cwd. It replays messages and even the interrupted tool before the load
  result. Suppress replay, then send the follow-up: the answer was `COBALT`.
- **A reply can end before work ends.** In `background` the async shell returns
  `completed` at 5.749 s with a shell id, not an exit code. The assistant says
  `STARTED` at 6.762 s while the 15-second command still runs. At 20.768 s a
  shell read carries `shell_exit`; the prompt returns `end_turn` at 22.976 s.
  The file existed then and 18 s later. In `background-child` the task launch
  completes at 5.394 s, text arrives at 6.573 s, and the child asks permission at
  7.640 s. `read_agent` reports idle before `end_turn` at 20.154 s. No later
  request arrived in 25 s. Neither probe reproduced work past the **RPC result**.
  Do not close on a text chunk or a launch tool's completion.
- **Usage.** `skills` returns total tokens 34,304 → 51,650 → 69,142. `steering`
  returns the same 46,150 on both overlapping requests. Count each increase once,
  not the sum of snapshots. In `resume` the cancelled result reports 34,298 and
  the next process reports 17,409: start a new counter on load. `usage_update`
  is context occupancy (`used`, `size`), not spend. Preserve cache and thought
  counters separately; no monetary price was measured.
- **Squawk.** `squawk` passes the real evidence-only stdio server in `mcpServers`.
  Copilot discovers `squawk-squawk_report`, requests permission and calls it.
  The tool returns `unavailable` as designed without a task controller. No task
  changed. `mcp` checks the successful path with Devin's stand-in (`pong cobalt`).
  This is not a test of a live controller or HTTP authentication.

## Settings and tool limits

`config` exposes `mode`, `model` and `allow_all`. `session/set_config_option`
accepts `model=auto`; the catalog has two Auto entries and no named alternative.
It rejects `gpt-5.6-sol` and `sonnet`. The launch flag `--model gpt-5.6-sol`
also fails at session creation (`launch`). `reasoning_effort` is recognized but
unsupported on Auto. `--model auto --reasoning-effort high` fails too (`effort`).
`effort` and `available_tools` are unknown option ids. Do not promise an effort
pin without a model advertising it. GitHub documents initial effort and tool
filters as launch options, not fields of `session/new`. Reapply them on Continue.

**Squawk can restrict the tools exposed at launch, including shell in the tested
subagents. It cannot rely on permission prompts alone or promise arbitrary task
policies.** `allowlist` starts with `--available-tools=view,task`. Neither the
parent nor its synchronous child created the requested marker. The child could
still call `view`. `limited-background` shows the same shell restriction and
absent marker for a background child; Copilot itself still issued `read_agent`.
`subagent` and `background-child` are positive controls: without the filter both
ran shell commands. `limits` also sets `--deny-tool=shell`; the replies say
`PARENT` and `CHILD` with **no shell calls**. That does not isolate the effect of
`--deny-tool`. Never use model text as evidence of execution.

Use a positive launch list plus permission checks. A child `view` in `allowlist`
needed no approval. Do not infer path restrictions, shell prefix rules, or safety
of parent-only MCP tools from this test. Omit delegation when child policy cannot
be enforced. Refuse a restricted launch if the remaining policy cannot be expressed.

## Proposed RunnerFacts

These are values for the [Squawk contract](../../packages/cezar/src/core/runner-facts.ts),
including adapter choices where ACP itself makes no guarantee.

| Fact | Value | Evidence or adapter rule |
| --- | --- | --- |
| `skillTriggerMidTurn` | `false` | `mid-skill`: `/wire-probe` returns `SKILL-OK` but cancels the running prompt. Queue it. |
| `skillUnknownName` | `silent` | `skills`: `/wire-unknown` becomes ordinary text, not an RPC error. |
| `skillsSeenBySession` | `at-start` | `skills` sees `wire-probe` but not `wire-later` added after start. `settings` advertises the latter and returns `LATER-OK`; `wire-disabled` is absent despite its file. |
| `inputDelivery` | `{mode:'boundary', humanInputAtTurnEnd:'always-held', consumption:'unobservable', acknowledgement:'response', via:'session/prompt'}` | `steering`: despite `_meta.steering.supported`, prompt 4 interrupts 3. No consumption receipt. Use the first live acknowledgement, not the pipe write. |
| `systemPromptOnResume` | `in-thread` | Prepend instructions to the opening message only. `resume` replays that message and recalls its word. |
| `missingSessionOnResume` | `replaced` | `missing`: `-32002` on load. Squawk's `AcpAgentSession.openSession` replaces an RPC failure with `session/new`; Copilot itself does not. |
| `nativeAsk` | `answerable` | `question`: `ask_user` → `elicitation/create` → accepted form `{color:'blue'}` → `Blue`. |
| `nativeSubagents` | `turn-held` | `background-child`: initial task completion is not child completion; prompt stayed open through child idle. |
| `childWork` | `none` | Conservative: `subagent` labels child items with an agent id but the sync parent call lacks that id. No reliable parent link for concurrent children. |
| `hookEvents` | `none` | `hooks`: `userPromptSubmitted` created the marker but emitted no hook item. Plan R77 and UI2 exemptions. |
| `humanPromptHold` | `acknowledgement` | `steering`: no input-read event; hold until ACP acknowledges. |
| `nativePermission` | `in-turn` | `permission`: `reject_once` fails the tool. `background-child` requests after text but before the prompt result. |
| `shutdownDescendants` | `process-group` | Recorder closes stdin and targets the spawned group. Even `background` exit 0 does not prove detached cleanup. |
| `transport` | `stdio` | `signed-out`: ACP v1 over the spawned process pipes. |
| `nativeTimerTool` | `null` | `timer`: no timer call on request. Do not map a slash command to a wake tool. |
| `costReport` | `cumulative` | `skills`, `steering`, `resume`: cumulative within each open process/session; normalize resets as above. |
| `sessionIdSource` | `native` | `resume`: `session/new` supplies the id, not the client. |
| `claudeModelAliases` | `false` | `config`: `sonnet` rejected. |
| `turnStart` | `on-write` | `resume`: no native turn-start frame; keep `AcpSession.prompt`'s synthetic start. |

## Changes to `@hearsay-tools/squawk/plugin/acp`

1. Reuse `AcpRunner`, process cleanup, boundary input, `loadFallback: true` and
   replay suppression. Allow distinguishing a missing session from auth or bad
   launch settings before replacing a failed load.
2. Let `AcpSession.initialize` advertise `elicitation: {form:{}}`. Route
   `elicitation/create` by request and tool id, validate form answers and send
   `{action:'cancel'}` on Stop instead of the permission outcome shape.
3. Surface config options and updates to the adapter. Expose a request path for
   `session/set_config_option` and propagate errors before the first prompt.
4. Preserve `_meta['github.com/copilot'].agentId` and index it by `toolCallId`
   **before** permission handling. `subagent` omits it from the permission itself.
   Apply child restrictions before trusting Squawk tool names. Do not parse a
   human-readable launch result to infer nesting.
5. Give `normalizeUsage` per-open state to convert `acpPromptUsage` snapshots
   to deltas before `addUsage`. Reset on load, not on each prompt. Keep altered
   tool naming, CLI flags and config id selection in the Copilot plugin.

## Reproduce

Use a fresh private directory on a disposable Linux host with Node, Git, Copilot
and the repository dependencies. This consumes quota. Some probes approve tool
requests automatically. The CLI inherits proxy and CA settings (use credential-free proxies); a scratch cwd and HOME **are not a sandbox**.

```sh
npm run build:server # builds the real tools for the squawk probe
state=$(mktemp -d)
mkdir -p "$state/home/.copilot/hooks" "$state/repo"
git init -q "$state/repo"
(cd "$state/repo" && env -i PATH="$PATH" HOME="$state/home" TERM=dumb copilot login --device-code)
printf '%s\n' '{"memory":false,"autoUpdate":false,"disabledSkills":["wire-disabled"]}' > "$state/home/.copilot/settings.json"
printf '%s\n' '{"version":1,"hooks":{"userPromptSubmitted":[{"type":"command","bash":"touch hook-ran"}]}}' > "$state/home/.copilot/hooks/probe.json"
node .ai/scripts/record-copilot-acp.mjs "$state/home" "$state/out"
```

A failed probe saves scrubbed frames with `incomplete: true`, continues to the next probe and sets exit code 1. A scrub or write error stops the run.

Append scenario names to run a subset. Run `skills` before `settings` on a fresh
home. If the expected `wire-later` file is missing or changed, `settings` records
an incomplete probe instead of starting a session. The hook was added for `hooks`, `allowlist`, `mid-skill` and subsequent
probes in this capture. The recorder reuses Devin's client, scrubber and stream
compaction. It removes thought chunks, replaces UUIDs within each file, keeps
only probe skills in command lists and drops duplicate command/config updates.
Review output before sharing. Never publish the home or sign-in output. Sign out
in the isolated home and discard the private state after recording.
