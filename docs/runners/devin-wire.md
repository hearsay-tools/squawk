# The Devin CLI ACP wire (CLI 3000.18.13)

This note records what Cognition's Devin CLI (`devin acp`) does on its Agent Client Protocol
(ACP v1) wire, measured live on Linux x86-64 on 2026-12-27 and 2026-12-28 for
hearsay-tools/squawk#5969. It informs the external ACP runner plugin planned in
hearsay-tools/squawk#5968.

The recorded, scrubbed frames live in [`docs/runners/devin-fixtures/`](./devin-fixtures/).

## How the recording is made

One script records every scenario in an isolated Devin home and disposable scratch git
repositories, then scrubs host paths, account values, emails, tokens and opaque secrets before
writing any file:

```sh
node .ai/scripts/record-devin-acp.mjs login     # sign in once into the recorder state folder
node .ai/scripts/record-devin-acp.mjs           # record every scenario into ./devin-recording
node .ai/scripts/record-devin-acp.mjs --list    # list scenarios and turn counts
node .ai/scripts/record-devin-acp.mjs logout    # sign out and delete the recorder state folder
```

Options: `--devin <path>`, `--out <folder>`, `--only <a,b>`, `--model <name>`, `--jobs <n>`,
`--state <folder>`. The script runs `devin acp --process-model in-process`, keeps host
`~/.config/devin` untouched, refuses to save any file whose raw JSONL or reassembled streamed
text still matches a leak rule, and cleans up any leftover child processes when a scenario ends.

## Build, files, sign-in and CLI surfaces

Measured on `devin 3000.18.13 (ff4183aacc5a)`, `linux-x64`, signed into a Devin Free account.

| Item | Observed value |
| --- | --- |
| Version output | `devin --version` prints one line: `devin 3000.18.13 (ff4183aacc5a)`. |
| ACP launch | `devin acp --process-model in-process` (stdio JSON-RPC 2.0, newline-delimited). Omitting `--process-model in-process` defaults to `daemon`, sharing a background daemon across clients. |
| Global flags before `acp` | `--config <path>`, `--model <model>`, `--permission-mode <normal\|accept-edits\|smart\|dangerous\|autonomous>`, `--sandbox`, `--process-model <daemon\|in-process>`, `--cloud`, `--respect-workspace-trust`. |
| `acp` flags | `--model <model>` (also `DEVIN_MODEL`), `--agent-type <summarizer\|review\|codemap\|lister>`, `--refusal-fallback <model>` (also `DEVIN_REFUSAL_FALLBACK`), `--cloud`, `--process-model <daemon\|in-process>`. |
| Account and config folders | Credentials: `$XDG_DATA_HOME/devin/credentials.toml` (`~/.local/share/devin/credentials.toml`). Config: `$XDG_CONFIG_HOME/devin/config.json` (`~/.config/devin/config.json`). MCP config: `~/.config/devin/mcp_config.json` (reported in `initialize._meta.mcpConfigPath`). Plans: `~/.devin/plans/plan-<hash>.md`. |
| Sign-in status | `devin auth status` reports sign-in state and account metadata; `devin auth login [--force-manual-token-flow]` signs in; `devin auth logout` signs out. `WINDSURF_API_KEY` is accepted as an API-key override. |
| Signed-out ACP behavior | `initialize` and `session/new` both succeed with an empty `HOME`. The first `session/prompt` fails with JSON-RPC error `-32000`: `"Please log in to use Devin. Use \`/login\` to authenticate again."` (`signed-out.ndjson`). |
| Native model discovery | `devin models list --format json` outputs `{ "families": [{ family_label, family_uid, slug, aliases, variants: [{ model_uid, label, description, max_output_tokens, cost_summary, is_new, is_beta }] }] }` (64 families on 3000.18.13) without a model turn. Note: this lists the full CLI catalog, whereas `session/new`'s `configOptions[id="model"].options` lists only the models enabled for the signed-in plan. |
| Native skill discovery | `devin skills list --json` outputs a JSON array of `{ name, description, triggers, provider, base_dir, display_name, warnings, errors }` without a model turn. `devin skills paths` prints all 6 skill directories. |

## Handshake, sessions, models and modes

- **`initialize`** (`config-options.ndjson`):
  - `protocolVersion`: `1`
  - `agentInfo`: `{ name: "affogato", title: "Devin Agent", version: "3000.18.13" }`
  - `authMethods`: `[{ id: "devin-browser", name: "Log in with browser", description: "Sign in via your browser" }]`
  - `agentCapabilities`:
    - `loadSession: true`
    - `promptCapabilities: { image: true, audio: false, embeddedContext: true }`
    - `mcpCapabilities: { http: true, sse: true }`
    - `sessionCapabilities: { list: {}, delete: {}, additionalDirectories: {}, close: { _meta: { "cognition.ai/force": true } } }` — **`resume` is absent**; sessions reopen via `session/load`.
    - `_meta` advertises `"cognition.ai/midTurnPrompts": true`, `"cognition.ai/multiRootWorkspace": true`, `"cognition.ai/questionAnswerContent": true`, `"cognition.ai/sessionDefaultConfigOptions": true`, and other Cognition extensions.
- **`session/new`** (`config-options.ndjson`):
  - Emits `config_option_update`, `current_mode_update`, `session_info_update` (`plugins_activated`), and `available_commands_update` before returning the result.
  - Mints a two-word slug `sessionId` (for example `exciting-textbook`).
  - Offers five modes: `accept-edits` (default, label `Code`), `smart`, `ask`, `plan`, and `bypass`.
  - Offers two `configOptions`: `mode` (`category: "mode"`) and `model` (`category: "model"`). **There is no `thought_level` config option.** Reasoning effort is encoded in the `model_uid` (for example `swe-2-1-low`, `swe-2-1-medium`, `swe-2-1-high`, `swe-2-1-xhigh`, `swe-2-1-max`).
  - On the signed-in Devin Free account, `configOptions[id="model"].options` listed `swe-2-flash-medium` (default, `cognition.ai/supportsImages: false`) and `swe-1-6-slow` (`cognition.ai/supportsImages: true`).
  - `session/set_config_option` switches `model` live (`swe-2-flash-medium` → `swe-1-6-slow`) and rejects unknown model IDs with JSON-RPC error `-32602`. `session/set_mode` switches `mode` live (`accept-edits` → `bypass`) and emits both `config_option_update` and `current_mode_update`.
- **Continue (`session/load`) and missing session**:
  - `session/load` in a new process replays prior history as `session/update` notifications (`config_option_update`, `current_mode_update`, `user_message_chunk`, `agent_message_chunk`, `session_info_update`, `usage_update`, `available_commands_update`) plus `_cognition.ai/turn_stats`, then returns `{ modes, configOptions }` (no `sessionId` field). The resumed model remembered `TANGERINE` from process 1 (`continue.ndjson`, `continue-2.ndjson`).
  - `session/load` for an unknown id fails with JSON-RPC error `-32016`: `"Session not found"`, `data: { "cognition.ai/errorKind": "session_not_found", "cognition.ai/retryable": false }` (`missing-session.ndjson`).
- **System prompt**:
  - Neither `initialize`, `session/new`, nor `session/load` accepts a system-prompt parameter. The runner must prepend `spec.systemPrompt` into the opening user prompt (`prependSystemPrompt`). Because `session/load` preserves the prior user turns in thread history (`continue-2.ndjson`), the initial prompt stays in thread on resume.

## Wire behavior by feature

### Tool frames and permissions

- Tool calls use UUID-style IDs (`call-<uuid>`). They carry `rawInput`, optional `kind` (`execute`, `edit`, etc.), optional `content` (`diff` for edits, `resource` preview for shell commands, `text` for outputs), and **no top-level `name`**. The native tool name is in `_meta["cognition.ai/inferenceToolName"]` (for example `exec`, `write`, `get_output`, `run_subagent`, `ask_user_question`, `mcp_list_tools`, `mcp__<server>__<tool>`).
- In default `accept-edits` mode:
  - File creation/edits (`write`) execute immediately with **0** `session/request_permission` calls (`prompt-edit.ndjson`).
  - Shell commands (`exec`) and MCP calls (`mcp__<server>__<tool>`) send `session/request_permission` with `allow_once`, `allow_session` (`allow_always`), `allow_always`, `reject_once`, etc. (`prompt-command.ndjson`, `mcp-tool.ndjson`, `mcp-http.ndjson`).
  - **Important payload detail:** `session/request_permission` sends `toolCall: { toolCallId, _meta: { "cognition.ai/editableCommand"?, "cognition.ai/permissionRule" } }` and omits `title`, `kind`, `rawInput`, `cognition.ai/inferenceToolName`, and `cognition.ai/subagent_context`. Callers must correlate `toolCallId` with the preceding `tool_call` update.
  - Answering `reject_once` marks the tool `failed` (`content: "Tool execution was rejected: User rejected this tool call"`, `_meta["cognition.ai/rejected"]: true`), prevents execution (`command ran: false`), and lets the model continue its turn (`permission-reject.ndjson`).

### MCP servers (stdio and HTTP)

- Both **stdio** (`mcp-tool.ndjson`) and **streamable HTTP with `Authorization: Bearer` headers** (`mcp-http.ndjson`) work in `session/new.params.mcpServers`. The HTTP descriptor matches `acpMcpBridge` verbatim (`{ type: "http", name, url, headers: [{ name: "Authorization", value: "Bearer …" }] }`).
- Devin discovers tools lazily via a built-in `mcp_list_tools` tool call (`rawInput: { server_name: "squawk" }`), then invokes `mcp__squawk__probe_ping` (`_meta["cognition.ai/toolName"]` and `_meta["cognition.ai/inferenceToolName"]` both equal `mcp__squawk__probe_ping`, `_meta["cognition.ai/eventType"]` is `mcp_tool_call`).
- Foreground subagents inherit the session's MCP servers and can call `mcp_list_tools` and `mcp__squawk__probe_ping`, forwarding `session/request_permission` to the ACP client (`subagent-foreground.ndjson`).

### Native questions (`elicitation/create`)

- When `initialize` advertises `clientCapabilities.elicitation.form = {}`, Devin exposes `ask_user_question` (`question.ndjson`):
  1. Emits `tool_call` (`_meta["cognition.ai/inferenceToolName"]: "ask_user_question"`, `rawInput.questions[]`).
  2. Sends a client JSON-RPC request `elicitation/create` (`mode: "form"`, `requestedSchema.properties.q0...`).
  3. Accepts `{ action: "accept", content: { q0: "Red" } }`, completes the tool call with `"Red"`, and continues the turn.
- Without `clientCapabilities.elicitation.form`, Devin omits `ask_user_question` completely (`question-unsupported.ndjson`: 0 `elicitation/create` requests, model replies `NO-TOOL`).

### Cancel (`Stop`) and shutdown

- **Cancel (`cancel.ndjson`)**: Sending `session/cancel` while a foreground `exec` (`sleep <marker>`, `timeout: 60000`) is running immediately (< 5 ms) marks the tool `failed` (`"Canceled due to user interrupt"`, `_meta["cognition.ai/canceled"]: true`), emits `_cognition.ai/agent_stopped { cause: "cancelled" }`, resolves `session/prompt` with `stopReason: "cancelled"`, and kills the child `sleep` process (`command left running: false`). A follow-up `session/prompt` on the same session succeeds (`end_turn`).
- **Shutdown (`shutdown.ndjson`)**: Closing stdin while a background `exec` (`timeout: 0`) is running causes `devin acp --process-model in-process` to exit `0` (`exit 0`). In the recorded run, `client.close()` also sent `SIGKILL` to the process group before the post-close check (`command running after close: false`, proving the background `sleep` stayed in Devin's process group); the recorder now checks survivors before `killGroup()` so future runs separate Devin's own stdin-close reaping from process-group cleanup.

### Mid-turn input and skills

- **Mid-turn steer (`midturn.ndjson`)**: Sending a second `session/prompt` while a foreground `exec` (`sleep 8 && echo slept`) is running causes Devin to move the shell into the background 2 ms later (`cognition.ai/background: true`), run an intermediate model step that reads the new prompt, wait for the shell via `get_output`, and answer with `PINEAPPLE`. Both `session/prompt` requests stay open until the turn ends, then **both** resolve within 4 ms of each other with `stopReason: "end_turn"`, **identical** `usage`, and **identical** `_meta["cognition.ai/userMessageId"]`.
- **Skills (`skills.ndjson`)**:
  - Skill directories (`devin skills paths`): global `~/.config/devin/skills`, `~/.config/cognition/skills`, `~/.agents/skills`; project `.devin/skills`, `.cognition/skills`, `.agents/skills`.
  - Project and user skills appear in `available_commands_update` (alongside 22 built-in slash commands and built-in skills).
  - A skill added on disk after `session/new` (`/probe-late`) executes immediately without restarting the session (`skillsSeenBySession: 'live'`), though no new `available_commands_update` is pushed.
  - A skill triggered during a running command (`/probe-user`) steers mid-turn, expands the skill (`USER-SKILL`), and completes alongside the running command (`skillTriggerMidTurn: true`).
  - An unknown `/probe-unknown` command makes no model call (no `usage_update`) and replies immediately with `agent_message_chunk`: `"Unknown command: /probe-unknown. Use /help to see available commands."` and `stopReason: "end_turn"`.

### Background commands and after-turn work

- In `background-command.ndjson`, a shell call started with `timeout: 0` returned immediately while staying `in_progress` (`cognition.ai/background: true`), and `session/prompt` ended with `stopReason: "end_turn"`.
- Eleven seconds later, with no prompt open, the background command exited (`tool_call_update status: "completed"`), woke the idle session (`cognition.ai/daemon/sessionStatus: { held: true, state: "working" }`), called `get_output`, requested `session/request_permission` for `touch woke.txt`, executed it, streamed `"WOKE"`, and ended with `_cognition.ai/agent_stopped { cause: "complete" }`.
- This proves `nativePermission: 'after-turn'` and gives `_cognition.ai/agent_stopped` as an explicit end signal for agent-started turns.

### Subagents (foreground and background)

- **Foreground (`subagent-foreground.ndjson`, with `_meta["cognition.ai/subagentSupport"]: true`)**:
  - Parent calls `run_subagent` (`call-<uuid>`), followed immediately by a synthetic `tool_call_update` whose `toolCallId` is the 8-hex child `agentId` (`4ddcde87`) carrying `_meta["cognition.ai/subagent_started"]`.
  - Every child `tool_call`, `tool_call_update`, `usage_update`, `agent_thought_chunk`, and `agent_message_chunk` arrives on the parent ACP stream tagged with `_meta["cognition.ai/subagent_context"]: { parentAgentId: "<agentId>" }`.
  - Child `exec` and `mcp__squawk__probe_ping` calls forward `session/request_permission` to the ACP client (2 requests; `child command ran: true`).
  - When finished, Devin sends `tool_call_update` for `<agentId>` with `_meta["cognition.ai/subagent_completed"]`, then completes the parent `run_subagent` call with the child summary.
- **Background (`subagent-background.ndjson`, default mode)**:
  - Parent calls `run_subagent` with `is_background: true`. `run_subagent` completes immediately (`"Background subagent started."`), and the synthetic `<agentId>` `tool_call_update` carries `cognition.ai/subagent_started { isBackground: true }`.
  - Devin kept `session/prompt` open while the background subagent ran (`_cognition.ai/turn_stats` arrived at `t=1.529`, but `session/prompt` did not resolve until `t=3.088`, after `subagent_completed` and the parent's summary reply).
  - Unapproved tools in a background subagent are **auto-denied without sending `session/request_permission`** (`permission requests: 0`, `child command ran: false`).

### Hooks and token usage

- **Hooks (`hooks.ndjson`, `hooks.hook-log.ndjson`)**:
  - `.devin/hooks.v1.json` runs `SessionStart` and `PreToolUse` command hooks, passing JSON on stdin (`hook_event_name`, `tool_name`, `tool_input`, `tool_use_id`, `session_id`, `prompt_id`).
  - A `PreToolUse` hook exiting `2` blocks the tool in **both the main agent and foreground subagents**, even in `bypass` mode, and emits a `tool_call` frame on the ACP wire with `status: "failed"` and `_meta: { "cognition.ai/eventType": "hook_execution", "cognition.ai/durationMs", "cognition.ai/executionId", "cognition.ai/hookId" }`.
  - Note: allowed `PreToolUse` calls and `SessionStart` ran (logged in `hooks.hook-log.ndjson`) without emitting a `hook_execution` frame on the wire; only hook blocks appeared on the wire.
- **Usage and extension notifications**:
  - Devin sends **two** `usage_update` notifications per inference step: one without `_meta["cognition.ai/subagent_context"]` and an identical copy 0–1 ms later with `{ parentAgentId: "root" }`.
  - `usage_update` carries no standard ACP `cost: { amount, currency }` field; `session/load` replay includes `_meta["cognition.ai/totalCreditCost"]` and `_meta["cognition.ai/totalAcuCost"]`.
  - `session/prompt` returns `usage: { totalTokens, inputTokens, outputTokens, cachedReadTokens }` equal to the **final inference step** of that turn (not cumulative across turns and not the sum of intermediate tool steps).
  - Non-standard notifications observed: `_cognition.ai/mcp/serversChanged`, `_cognition.ai/thinking_complete`, `_cognition.ai/turn_stats`, `_cognition.ai/agent_stopped`, and `_cognition.ai/output`.

## `RunnerFacts` for Devin

All 19 top-level fields from [`packages/cezar/src/core/runner-facts.ts`](../../packages/cezar/src/core/runner-facts.ts), with `inputDelivery` expanded into its 5 `InputDelivery` properties from [`packages/cezar/src/core/agent-runner.ts`](../../packages/cezar/src/core/agent-runner.ts) (`mode`, `consumption`, `acknowledgement`, `humanInputAtTurnEnd`, `via`):

| Field | Value | Evidence |
| --- | --- | --- |
| `skillTriggerMidTurn` | `true` | `skills.ndjson`: `/probe-user` sent during foreground `sleep 6 && echo slept` backgrounded the shell, expanded the skill (`USER-SKILL`), and finished the turn. |
| `skillUnknownName` | `'error'` (with `updateError`) or `'silent'` (raw) | `skills.ndjson`: `/probe-unknown` makes no model call and returns `agent_message_chunk` `"Unknown command: /probe-unknown. Use /help to see available commands."` with `stopReason: "end_turn"`. Mapping `acpTextFailure(/^Unknown command: \//)` gives `'error'`; leaving it as plain text gives `'silent'`. |
| `skillsSeenBySession` | `'live'` | `skills.ndjson`: `.agents/skills/probe-late/SKILL.md` written after `session/new` ran immediately on `/probe-late` (`LATE-SKILL`). |
| `inputDelivery.mode` | `'steer'` | `midturn.ndjson`: second `session/prompt` sent during `sleep 8 && echo slept` backgrounded the command in 2 ms, ran a model step reading the steer, and included `PINEAPPLE` in the final reply. |
| `inputDelivery.consumption` | `'unobservable'` | `midturn.ndjson`: no wire frame reports when the steered prompt was read. |
| `inputDelivery.acknowledgement` | `'response'` | `midturn.ndjson`, `skills.ndjson`: both prompts settle at turn end (0–4 ms apart); an opening prompt is acknowledged by its first work update (or response), and a steer by its response. |
| `inputDelivery.humanInputAtTurnEnd` | `'held-when-late'` (not separately probed; safe default) | Mid-turn steer during a command was read in-turn (`midturn.ndjson`), but a steer arriving during the final tool-free text chunk was not separately probed. Default to `'held-when-late'` until a late-chunk probe proves `'never-held'`. |
| `inputDelivery.via` | `'ACP session/prompt over stdio'` | `midturn.ndjson`. |
| `systemPromptOnResume` | `'in-thread'` | No wire field carries a system prompt on `initialize`, `session/new`, or `session/load`; prepending `spec.systemPrompt` to turn 1 keeps it in thread history across `session/load` (`continue.ndjson`, `continue-2.ndjson`). |
| `missingSessionOnResume` | `'replaced'` | `missing-session.ndjson`: `session/load` returns `-32016: Session not found`; `AcpAgentSession.openSession` catches `AcpRpcError` and opens a fresh `session/new`. |
| `nativeAsk` | `'answerable'` (with `elicitation.form`) or `'none'` (without) | `question.ndjson`: declaring `clientCapabilities.elicitation.form = {}` enables `ask_user_question` via `elicitation/create` and returns `"Red"`. `question-unsupported.ndjson`: omitting it hides `ask_user_question` (`NO-TOOL`), routing questions through `squawk_ask`. |
| `nativeSubagents` | `'turn-held'` | `subagent-foreground.ndjson` and `subagent-background.ndjson`: `session/prompt` stayed open across both foreground and background subagents until `cognition.ai/subagent_completed` and the parent's reply. Verify with a long-running (> 15 s) background subagent when building the plugin; if Devin releases the turn early for slow background children, switch to `'reported'` using `cognition.ai/subagent_started` / `cognition.ai/subagent_completed`. |
| `childWork` | `'nested'` | `subagent-foreground.ndjson`, `tool-limits.ndjson`, `hooks.ndjson`: child tool calls, messages, thoughts and usage stream directly over the parent ACP pipe with `_meta["cognition.ai/subagent_context"].parentAgentId` matching `cognition.ai/subagent_started.agentId`. |
| `hookEvents` | `'reported'` | `hooks.ndjson`: hook blocks arrive directly on the ACP wire as `tool_call` frames with `_meta["cognition.ai/eventType"]: "hook_execution"` (with `durationMs`, `executionId`, `hookId`). |
| `humanPromptHold` | `'acknowledgement'` | `midturn.ndjson`: no consumption signal exists on the wire. |
| `nativePermission` | `'after-turn'` | `background-command.ndjson`: a background command completed 11 s after `end_turn`, woke the idle session, and sent `session/request_permission` (`touch woke.txt`) with no prompt open. |
| `shutdownDescendants` | `'process-group'` (or `'observed-tree'` via `AcpProcess`) | `shutdown.ndjson`: closing stdin caused `devin acp --process-model in-process` to exit `0`, and signalling the process group terminated the background `sleep <marker>` child (`command running after close: false`). `cancel.ndjson`: `session/cancel` also killed the foreground `sleep <marker>` child. |
| `transport` | `'stdio'` | Every fixture uses `devin acp --process-model in-process` over stdin/stdout. |
| `nativeTimerTool` | `null` | No native timer or schedule tool appears in `available_commands_update` or tool definitions (`prompt-edit.ndjson`, `skills.ndjson`). |
| `costReport` | `'per-turn'` | `continue.ndjson`, `continue-2.ndjson`, `prompt-command.ndjson`: `session/prompt` returns per-turn `usage` (specifically the last inference step's token counts, not a cumulative session sum); `usage_update` carries no USD `cost` object. |
| `sessionIdSource` | `'native'` | `session/new` mints its own slug id (`config-options.ndjson`: `exciting-textbook`). |
| `claudeModelAliases` | `false` | `config-options.ndjson` and `devin models list --format json`: uses Devin `model_uid` values (`swe-2-flash-medium`, `claude-sonnet-5-6-medium`, etc.), not bare Claude aliases (`sonnet`, `haiku`). |
| `turnStart` | `'on-write'` | ACP has no native turn-start frame on `session/prompt`; `AcpSession.prompt` emits `turn.started` on write. |

## Enforcing task tool limits (including in subagents)

**Yes.** Squawk can enforce a task's tool limits on Devin, **including inside subagents**, by
combining Devin's launch config deny rules, `PreToolUse` hooks, and ACP permission policy:

| Mechanism | Main agent | Foreground subagent | Background subagent | Notes and caveats |
| --- | --- | --- | --- | --- |
| Launch `--config <path>` with `permissions.deny` (`tool-limits.ndjson`) | **Enforced**, even in `bypass` mode | **Enforced**, even in `bypass` mode | **Enforced** | Blocked `exec` (`touch main-shell.txt`, `touch child-shell.txt`) and `write` (`main-edit.txt`, `child-edit.txt`) after `session/set_mode bypass`. Note: `permission_mode: "dangerous"` in `--config` did **not** override `session/new`'s default `accept-edits` mode. |
| `.devin/hooks.v1.json` `PreToolUse` command hook exiting `2` (`hooks.ndjson`, `hooks.hook-log.ndjson`) | **Enforced**, even in `bypass` mode | **Enforced**, even in `bypass` mode | Runs in harness | Hook received `SessionStart`, main `exec` (blocked), `run_subagent` (allowed), and child `exec` (blocked inside the subagent). Enforces fine-grained rules (`bashAllowlist` prefixes, path checks, MCP tool filters). Caveat: hook stdin carries `session_id` and `tool_use_id`, not `parentAgentId`. |
| ACP `session/request_permission` via `acpToolPolicy` (`prompt-command.ndjson`, `permission-reject.ndjson`, `subagent-foreground.ndjson`, `subagent-background.ndjson`) | **Enforced for `exec` and MCP** in `accept-edits` mode; **bypassed for file edits** (`prompt-edit.ndjson`) | **Enforced for `exec` and MCP** (forwarded to client) | **Auto-denied** by Devin (0 permission requests) | In default `accept-edits` mode, `write`/`edit` run with 0 permission requests. To gate edits through `session/request_permission` or block them, pair `acpToolPolicy` with `--config` `permissions.deny` / `PreToolUse` hooks (or launch with a stricter permission mode). |

**Subagent safety (`isSubagentToolCall` and `squawk_done`):**

- Foreground subagents can call Squawk's MCP tools (`subagent-foreground.ndjson`: child called `mcp__squawk__probe_ping`).
- Every child `tool_call` carries `_meta["cognition.ai/subagent_context"] = { parentAgentId: "<8-hex>" }`, whereas root calls carry either no `subagent_context` or `{ parentAgentId: "root" }` (on `usage_update`).
- However, `session/request_permission` does **not** repeat `cognition.ai/subagent_context`. The Devin adapter must record child `toolCallId`s from `tool_call` updates and refuse any child call to parent-only Squawk tools (`squawk_done`, `squawk_ask`, etc.) inside `permissionPolicy` **before** `acpToolPolicy`'s `trustedNames` fast-path approves them.

## Changes needed in `@hearsay-tools/squawk/plugin/acp`

What already works unchanged in [`packages/cezar/src/plugin/acp.ts`](../../packages/cezar/src/plugin/acp.ts):
- `acpMcpBridge` (`core/acp/mcp-bridge.ts`): streamable HTTP MCP with `Authorization: Bearer` works directly (`mcp-http.ndjson`).
- `AcpAgent.loadFallback` (`core/acp/session.ts`, `core/acp/agent-session.ts`): `session/load` with history-replay dropping and automatic `session/new` replacement on `-32016` already works (`continue-2.ndjson`, `missing-session.ndjson`).
- `AcpProcess` (`core/acp/agent-process.ts`): stdio transport, stderr tail, and process-tree cleanup already work (`shutdown.ndjson`).

Concrete changes needed in `@hearsay-tools/squawk/plugin/acp` before a Devin plugin can ship cleanly:

1. **Custom `initialize` `clientCapabilities` (`core/acp/session.ts`, `core/acp/protocol.ts`)**
   - `AcpSession.initialize()` hardcodes `clientCapabilities: { fs: { readTextFile, writeTextFile: false } }`.
   - Add an optional `clientCapabilities` (or hook) to `AcpSessionOptions` / `AcpHooks` so a plugin can advertise `elicitation: { form: {} }` (required to enable `ask_user_question`, `question.ndjson`) and `_meta: { 'cognition.ai/subagentSupport': true }` (`subagent-foreground.ndjson`).
2. **Client-side `elicitation/create` support for native questions (`core/acp/session.ts`, `core/acp/protocol.ts`)**
   - `AcpSession.request()` only accepts `fs/read_text_file` and `session/request_permission`, rejecting `elicitation/create` with `-32601`.
   - `AcpSession.cancelPermissions()` resolves all pending requests with `{ outcome: { outcome: 'cancelled' } }`, which is invalid for `elicitation/create` (needs `{ action: 'cancel' }`).
   - Add an `elicitationAsk?(params)` hook (or `AcpAsk.cancel` result) so `AcpSession` can map `elicitation/create` to `ask.requested`, return `{ action: 'accept', content }` from `respondAsk()`, and cancel cleanly with `{ action: 'cancel' }`.
3. **Subagent-aware `acpToolPolicy` and `toolCallId` lookup (`core/acp/tool-policy.ts`, `core/acp/session.ts`)**
   - Devin's `session/request_permission` omits `rawInput`, `title`, `cognition.ai/inferenceToolName`, and `cognition.ai/subagent_context` — all of which arrive on the preceding `tool_call` update.
   - `acpToolPolicy()` unconditionally auto-approves `trustedNames` (`squawk_*`) before checking whether the caller is a subagent.
   - Pass tracked tool metadata (or allow a pre-check / `isSubagentToolCall` guard in `acpToolPolicy` / `AcpAgent`) so `bashAllowlist`, tool-name matching, and blocking subagent `squawk_done` calls work accurately.
4. **Extension notifications for `agentWorkEnds` (`core/acp/session.ts`, `core/acp/protocol.ts`, `core/acp/replay.ts`)**
   - `AcpSession.notification()` drops every notification whose `method !== 'session/update'`.
   - Devin sends `_cognition.ai/agent_stopped` (`{ cause: "complete" | "cancelled" }`) at the exact end of agent-started turns after background commands (`background-command.ndjson`).
   - Forward non-`session/update` notifications to an optional `AcpHooks.notification?(method, params)` hook (and allow `agentWorkEnds` or a session helper to close an agent-started turn from it), both live and in `mapAcpFrame`.
5. **Subagent-tagged `agent_message_chunk` / `agent_thought_chunk` / `usage_update` handling (`core/acp/events.ts`)**
   - Devin streams child assistant text, thoughts, and token usage on the parent pipe with `_meta["cognition.ai/subagent_context"] = { parentAgentId: "<8-hex>" }` (`subagent-foreground.ndjson`, `hooks.ndjson`).
   - `AcpEvents.content()` currently merges all `agent_message_chunk` updates into the parent's top-level assistant message and v1 `output.text`, and `AcpEvents.usage()` emits every `usage_update` (Devin emits two identical root `usage_update` frames per step plus child `usage_update` frames).
   - Allow `AcpHooks` (or `AcpEvents`) to nest or filter subagent chunks cleanly without polluting parent text or emitting spurious `tool` cards for synthetic `<agentId>` `tool_call_update` frames.
6. **Hook event (`UiHookItem`) emission in `AcpEvents` (`core/acp/events.ts`, `core/acp/protocol.ts`)**
   - Devin reports hook blocks on the wire as `tool_call` frames with `_meta["cognition.ai/eventType"]: "hook_execution"` (`hooks.ndjson`).
   - `AcpEvents.tool()` always maps `tool_call` to `UiToolItem` (`kind: 'tool'`). Add a hook in `AcpEvents` so an adapter can map provider hook frames to `UiHookItem` (`kind: 'hook'`) in order (after flushing open text blocks), working identically in live sessions and `mapAcpFrame` replay.
7. **Mid-turn steer usage deduplication (`core/acp/session.ts`, `core/acp/replay.ts`)**
   - On a mid-turn steer (`midturn.ndjson`, `skills.ndjson`), Devin resolves **both** `session/prompt` requests at turn end with identical `usage` and identical `_meta["cognition.ai/userMessageId"]`.
   - `AcpSession.finishPrompt()` and `replay.ts` sum `usage` across every prompt response in the turn (`addUsage`), which double-counts tokens on steered turns.
   - Pass the full prompt result (including `_meta`) to `normalizeUsage` or let the runner deduplicate repeated steer-result usage by `userMessageId`.
8. **Model + effort composition and `session/set_mode` (`core/acp/agent-session.ts`, `core/acp/session.ts`)**
   - Devin encodes effort in `model_uid` and has no `thought_level` `configOption`, so `AcpAgentSession.setEffort()` currently emits a spurious `"has no effort setting; ignoring requested effort"` note whenever `spec.effort` is set.
   - Add an optional `resolveModel?(model, effort, offered)` hook on `AcpAgent` so plugins can combine `(model, effort)` into one `model_uid` before calling `setConfigOption('model', ...)`, and optionally expose `AcpSession.setMode(modeId)` for `session/set_mode`.
9. **Quiet handling of `user_message_chunk` (`core/acp/events.ts`)**
   - `AcpEvents.mapUpdate()` lacks a case for `user_message_chunk` (seen in `continue-2.ndjson`), falling into `default:` and emitting `"ACP ignored unsupported session/update"` if one arrives outside `session/load`. Ignore `user_message_chunk` quietly alongside `session_info_update` and `available_commands_update`.

## Fixtures

All fixtures are stored in [`docs/runners/devin-fixtures/`](./devin-fixtures/). Each `.ndjson` line
is `{"t": <seconds since launch>, "from": "client" | "agent", "frame": <JSON-RPC frame>}` (except
`hooks.hook-log.ndjson`, which holds the scrubbed JSON stdin payloads received by the hook script).
On the live wire Devin streams small word/token text chunks ~8 ms apart; the recorder coalesces
adjacent `agent_thought_chunk` / `agent_message_chunk` frames with identical `_meta` other than
`cognition.ai/timestamp` so every fixture stays compact and readable while keeping all text,
subagent tags, and protocol events intact. Host paths are replaced with `/work`, `/home/user`,
`/tmp`, and `/recorder/`. No credentials, account names, emails, or tokens appear in any file.

| File | Scenario | What it shows |
| --- | --- | --- |
| [`summary.json`](./devin-fixtures/summary.json) | All 20 scenarios | CLI version (`3000.18.13`), platform, date, pass/leak status, frame counts, and scenario notes |
| [`signed-out.ndjson`](./devin-fixtures/signed-out.ndjson) | `signed-out` | `initialize` and `session/new` succeed signed out; `session/prompt` returns `-32000` login error |
| [`config-options.ndjson`](./devin-fixtures/config-options.ndjson) | `config-options` | `initialize` capabilities, `modes`, `configOptions` (`mode`, `model`, no `thought_level`), live `session/set_config_option` model switch, `-32602` on unknown model |
| [`missing-session.ndjson`](./devin-fixtures/missing-session.ndjson) | `missing-session` | `session/load` for a nonexistent id returns `-32016: Session not found` (`cognition.ai/errorKind: "session_not_found"`) |
| [`prompt-edit.ndjson`](./devin-fixtures/prompt-edit.ndjson) | `prompt-edit` | File creation (`write`) in default `accept-edits` mode runs with 0 permission requests and emits a `diff` content item |
| [`prompt-command.ndjson`](./devin-fixtures/prompt-command.ndjson) | `prompt-command` | Shell command (`exec`) asks `session/request_permission`, runs after `allow_once`, and returns exit status + output |
| [`permission-reject.ndjson`](./devin-fixtures/permission-reject.ndjson) | `permission-reject` | Shell command refused with `reject_once` closes `failed` (`cognition.ai/rejected: true`), does not run, and lets the model reply |
| [`cancel.ndjson`](./devin-fixtures/cancel.ndjson) | `cancel` | `session/cancel` during foreground `sleep` fails the tool (`cognition.ai/canceled: true`), returns `stopReason: "cancelled"`, kills the child process, and allows a follow-up prompt |
| [`continue.ndjson`](./devin-fixtures/continue.ndjson), [`continue-2.ndjson`](./devin-fixtures/continue-2.ndjson) | `continue` | Two processes: turn 1 remembers `TANGERINE`; process 2 calls `session/load`, replays 11 updates, and recalls `TANGERINE` |
| [`midturn.ndjson`](./devin-fixtures/midturn.ndjson) | `midturn` | Second `session/prompt` during `sleep 8 && echo slept` backgrounds the shell in 2 ms, steers the turn (`PINEAPPLE`), and resolves both prompts together with identical `usage` |
| [`question.ndjson`](./devin-fixtures/question.ndjson) | `question` | With `clientCapabilities.elicitation.form = {}`, `ask_user_question` sends `elicitation/create` and receives `{ action: "accept", content: { q0: "Red" } }` |
| [`question-unsupported.ndjson`](./devin-fixtures/question-unsupported.ndjson) | `question-unsupported` | Without `elicitation.form`, Devin hides `ask_user_question` and replies `NO-TOOL` |
| [`background-command.ndjson`](./devin-fixtures/background-command.ndjson) | `background-command` | Background command finishes 11 s after `end_turn`, wakes the idle session, asks `session/request_permission` for `touch woke.txt`, runs it, and ends with `_cognition.ai/agent_stopped` |
| [`shutdown.ndjson`](./devin-fixtures/shutdown.ndjson) | `shutdown` | Closing stdin exits `0` and process-group cleanup terminates the background `sleep` child |
| [`subagent-foreground.ndjson`](./devin-fixtures/subagent-foreground.ndjson) | `subagent-foreground` | Foreground subagent (`cognition.ai/subagentSupport: true`) forwards `exec` and `mcp__squawk__probe_ping` permissions, tags child frames with `parentAgentId`, and completes `run_subagent` |
| [`subagent-background.ndjson`](./devin-fixtures/subagent-background.ndjson) | `subagent-background` | Background subagent holds the parent prompt until completion and auto-denies unapproved `exec` with 0 permission requests |
| [`tool-limits.ndjson`](./devin-fixtures/tool-limits.ndjson) | `tool-limits` | `--config` `permissions.deny: ["exec", "edit", "write"]` blocks both shell and file writes in both main agent and foreground subagent even after `session/set_mode bypass` |
| [`mcp-tool.ndjson`](./devin-fixtures/mcp-tool.ndjson) | `mcp-tool` | Stdio MCP server (`squawk`) discovered via `mcp_list_tools` and called via `mcp__squawk__probe_ping` with permission request |
| [`mcp-http.ndjson`](./devin-fixtures/mcp-http.ndjson) | `mcp-http` | Streamable HTTP MCP server with `Authorization: Bearer` header (`acpMcpBridge` shape) succeeds end-to-end |
| [`skills.ndjson`](./devin-fixtures/skills.ndjson) | `skills` | Project skill, live late skill added mid-session, unknown `/probe-unknown` command, and mid-turn `/probe-user` skill steer |
| [`hooks.ndjson`](./devin-fixtures/hooks.ndjson), [`hooks.hook-log.ndjson`](./devin-fixtures/hooks.hook-log.ndjson) | `hooks` | `.devin/hooks.v1.json` `PreToolUse` hook exiting `2` blocks `exec` in both main agent and foreground subagent (even in `bypass` mode) and emits `hook_execution` wire frames |
