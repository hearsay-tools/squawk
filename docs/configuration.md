# Configuration (optional)

Zero config is the default — everything below is opt-in via the project's
`config.json` in `.ai/squawk/` (`.ai/cezar/` before the project moves). A missing
or malformed file uses the defaults, a bad value falls back to its own default,
nothing blocks startup, and the cockpit never saves over a file that is not valid
JSON:

```jsonc
{
  "worktreeRetention": 10,   // keep the last N finished worktrees on disk; 0 = unlimited (no reclaim, no branch sweep)
  "defaultRunner": "claude", // agent backend: "claude" (default) · "codex" · "opencode" · "pi" · "omp" · "antigravity"
  "modelsLocked": true,      // optional: native per-runner model is fixed/read-only; runner stays selectable
  "plannerModel": "sonnet",  // model the "Plan first" button uses to draft chains
  "baseBranch": "develop",   // branch worktrees fork from + PRs target (also settable in the Git view)
  "worktreeSetup": { "commands": ["npm ci"] }, // prepare each new worktree before the agent starts (below)
  "worktreeTeardown": { "commands": ["docker compose down"] }, // stop a task worktree's own services before removal (below)
  "allowWorkers": true,      // project default for new tasks' "Allow Squawk workers" switch (overridable per task)
  "allowMessaging": true,    // project default for new tasks' "Allow task messaging" switch (overridable per task)
  "spawnGrant": {            // project root spawn grant tree (up to 3 delegation hops / 4 task layers)
    "kinds": ["owned-isolated", "shared"],
    "live": 32,
    "children": { "kinds": ["shared"], "live": 1 }
  }
}
```

Put the same `"modelsLocked": true` key in `<config>/config.json` to apply it
to every registered project. When the key is absent or `false` in both config
files (and `HSQ_AGENT_MODELS_LOCKED` (`CEZ_AGENT_MODELS_LOCKED` fallback) is not `1`), each runner's normal model
selector uses that runner's discovered model list. While locked, the model is
shown read-only and follows the selected runner's native settings; the runner
itself remains selectable.

Run data (`runs.db` and its `-wal`/`-shm` files, the `runs.json.pre-sqlite*.bak`
backups, NDJSON event logs, worktrees, `todos.json`) is git-ignored
automatically; your workflows and skills stay committable. See [run history recovery](run-history-recovery.md) for backup and repair steps.

Settings that belong to *you* rather than to a repo — the parallel cap
(`maxParallel`, default **2**), the per-task memory ceiling and the checkout
root — live once in `<config>/config.json`, alongside the
project registry, and are edited from
**Settings → Resources** and **Settings → Projects**. A `maxParallel` left over
in a repo's `.ai/squawk/config.json` is imported into the workspace file the
first time Squawk boots there, and ignored afterwards.

### Skill lists and accounts

A skill is an entry the selected runner reports. Squawk lists metadata and sends native
triggers. It reads no skill file, injects no skill body and installs no skills.
The runner owns discovery, including project folders, user skills and plugins.
Skills follow the step's account home, not a shared Squawk library.

`GET /runner-skills?runner=<id>&account=<account>` is project-scoped under
`/api/v1/p/:projectId` (the boot project's `/api/v1` form also works). An omitted account
uses the project's session account. The response holds `runner`, `skills`, `problems`,
`source` (`live`, `cache` or `unavailable`) and an optional `reason`.
Each entry has `id`, `name` and optional `description`, `scope`, `plugin` and `path`.
Use `id` for references and triggers; `name` is display text.
Do not fill missing metadata by reading files.

The server shares one `RunnerSkillCatalog`, keyed by runner, account home and working
folder. Its default cache lifetime is 300 seconds. Concurrent reads join; each probe has
a deadline. `refresh=1` invalidates the entry before reading. A failed probe retains the
last good list with a reason, or answers `unavailable` when none exists.
A picker with an unavailable list still accepts a typed id; step open checks it.

### Session-start context

Squawk normally adds the handoff to the opening message of a fresh session,
including a worker’s. A native resume neither injects it again nor logs a new injection. A leading native
slash command must come first, so the agent reads the file instead.

Add shared team context in `.ai/squawk/context.yaml` (`.ai/cezar/context.yaml` before a
project moves), and host-local rules or overrides in gitignored `context.local.yaml`:

```yaml
version: 1
rules:
  - id: project-vision
    on: session_start
    target: both          # parent · worker · both
    template: |
      Project vision:
      {{file:docs/vision.md}}
```

The whole prefix is capped at 64 KiB, blocks that do not fit are skipped whole, and fresh launches
log which blocks they applied or skipped. See [Session-start context](context-injection.md#when-it-applies)
for **Continue**, recovery, limits and error handling.

### Preparing new worktrees

A new isolated worktree does not include installed dependencies from your
checkout. Set `worktreeSetup` to prepare it before the agent’s first turn:

```jsonc
// .ai/squawk/config.json (.ai/cezar/config.json before the project moves)
"worktreeSetup": {
  "commands": ["npm ci", "cp \"$HSQ_PROJECT_ROOT/.env\" .env"],
  "timeoutSeconds": 900 // optional, per command; default 900, max 7200
}
```

Or edit it in **Settings → Worktrees → Prepare new worktrees**, one command per line. These are
commands the host runs, so a hosted cockpit (`HSQ_REMOTE=1` or `CEZ_REMOTE=1`) shows it read-only until the host
operator runs `hsq remote-settings enable` ([Remote settings administration](server-install/remote-settings.md)).

- **When it runs.** Squawk runs setup when it creates an isolated worktree for a
  task or worker, including when Continue rebuilds a reclaimed worktree. Setup
  does not run in project mode, in a non-Git directory or for a
  [shared worker](workers.md#shared-workspace) in its parent’s directory.
- **How it runs.** Each command runs as `bash -lc '<command>'` in the worktree root, in order,
  and the setup stops at the first command that fails or times out. Up to 20 commands.
- **What it can see.** The same curated environment the live preview gives a dev server: your
  `PATH`, `HOME` and the shell basics, but no agent API keys and no GitHub token. A private
  registry token reaches it through `HSQ_ENV_PASSTHROUGH=NPM_TOKEN` (`CEZ_ENV_PASSTHROUGH` fallback) (or the tool's own config
  file under `HOME`). It also gets `HSQ_PROJECT_ROOT` (`CEZ_PROJECT_ROOT` fallback) (the main checkout, for copying untracked
  files like `.env`) and `HSQ_TASK_ID` (`CEZ_TASK_ID` fallback).
- **What you see.** The task thread shows a "Ran `<command>`" card per command with its output
  (the last 20 KB) and a line with the outcome and duration.
- **What the agent sees.** Its first message says what ran, so it doesn't repeat the install.
  If a command fails or times out, the agent still starts and its first message names the
  command, the exit code and the end of the output, so it can fix the cause or work around it.
- **Keep generated files gitignored.** Autosave commits whatever Git doesn't ignore, so anything
  setup creates outside `.gitignore` becomes part of the task's changes. `node_modules/` and
  `.venv/` are usually ignored already.

Without the key nothing runs, exactly as before. Examples:

| Project | `commands` |
| --- | --- |
| npm | `["npm ci"]` |
| pnpm | `["pnpm install --frozen-lockfile"]` |
| Python (uv) | `["uv sync --frozen"]` |
| Go | `["go mod download"]` |
| Rust | `["cargo fetch"]` |
| Copy local env | `["cp \"$CEZ_PROJECT_ROOT/.env\" .env"]` |

### Stopping a task worktree's services before removal

A task or worker worktree can start services that keep running after the task settles: a test
server, a file watcher, or a container. Give the project a `worktreeTeardown` and Squawk runs
those commands in a task's own worktree before removing it (task Delete, Remove worktree,
worker destroy, and directory-only retention reclaim), before stopping the task's process scope:

```jsonc
// .ai/squawk/config.json (.ai/cezar/config.json before the project moves)
"worktreeTeardown": {
  "commands": ["command -v my-watcher >/dev/null 2>&1 && my-watcher stop . || true"],
  "timeoutSeconds": 120 // optional, per command; default 900, max 7200
}
```

The key has the shape, limits, and environment of `worktreeSetup`. Commands run in order only
in a worktree whose ownership Squawk has proven, and never for shared or project-directory
tasks. The first failure or timeout stops teardown without blocking removal: Squawk logs the
failure (recording a `worktree teardown failed:` event when the run record survives, and
showing a warning toast on Delete), then stops the task's process scope. Stopping the scope
ends what the task started (on macOS, and on Linux without cgroup delegation, a process that
left the task's process groups can survive; see
[ADR 0032](adr/0032-prove-process-and-workspace-ownership-before-cleanup.md)). On Windows,
every task's outer Job Object keeps `KILL_ON_JOB_CLOSE`, so a plain task's `hsq job` also
ends when the cockpit exits. A process that Squawk did not start for the task is never
signalled and does not block removal. If a task process refuses to stop or a live foreign
controller owns the task, Delete and Remove worktree return `409` naming the blocker and keep
the worktree and run record intact; worker destroy stays `incomplete` and retries. Retention
reclaim skips any finished task whose process scope is still non-empty. Without the key, no
teardown command runs.

Or edit it in **Settings → Worktrees → Stop worktree services before removal**, one command per
line. Like setup, a hosted cockpit shows it read-only until the host operator runs
`hsq remote-settings enable`.

### Editing the agents' own config (Settings → Agent config)

Squawk picks *which* agent runs; **Settings → Agent config** lets you edit *how* it
behaves — the raw config files Claude, Codex, OpenCode, pi and OMP read
for settings, MCP, and memory. Antigravity exposes no files here: Squawk sends it tools and
instructions over ACP, and its pane notes that it uses your existing Antigravity setup. In the multi-project cockpit the section is project-scoped:
repo-relative files resolve from the selected project's root, while user-scope
files continue to resolve from the agent's home.

Each file keeps its native format and vendor-documented precedence. Tracked
files reach task worktrees after commit; Claude's gitignored personal layer is
seeded into each run's worktree. Config files can define hooks and MCP commands that run
on the host, so a hosted cockpit (`HSQ_REMOTE=1` or `CEZ_REMOTE=1`) is read-only and never serves home-file
contents until the host operator runs `hsq remote-settings enable`
([Remote settings administration](server-install/remote-settings.md)).

### Remote hosts

A remote host needs no setting in `config.json` and no environment variable of its own. Add one with `hsq host add <ssh-alias>` (saved in `<config>/hosts.json`). See [Remote access](remote-access.md#remote-execution-hosts-hsq-host).

---

Useful environment variables:

| Var | Effect |
|---|---|
| `HSQ_*` settings (`CEZ_*` fallback) | Ordinary settings prefer a defined HSQ value, including empty. Home and hosted-mode REMOTE use the separate rules below. Both home locators and inherited controller authority are removed from child environments, even in full-env mode. |
| `CEZ_DELEGATION` | Retired (hearsay-tools/cezarion#2784); has no effect. Workers and task messaging are per-task settings, both on by default. See [Owned workers](workers.md#owned-workers). |
| `HSQ_DELEGATION_URL`, `CEZ_DELEGATION_URL`, `HSQ_DELEGATION_TOKEN`, `CEZ_DELEGATION_TOKEN` | Internal generated session values; do not configure or copy them. Tokens rotate on Continue/restart and are revoked when the session/controller closes. |
| `HSQ_REMOTE`, `CEZ_REMOTE` | Hosted mode: exact `1` under either name disables local handoff and local settings administration. Empty or `0` cannot cancel the other name's hosted-mode pin. Server installers pin both names. |
| `HSQ_API_PORT`, `CEZ_API_PORT` | Local service port used by the development web proxy; defaults to 4321. |
| `HSQ_CODEX_NETWORK`, `CEZ_CODEX_NETWORK` | Codex sandbox network access: exact `0` disables it. |
| `HSQ_CODEX_REASONING`, `CEZ_CODEX_REASONING` | Codex reasoning summary: auto (default), concise, detailed or none. |
| `HSQ_RELEASE_CHANNEL`, `CEZ_RELEASE_CHANNEL` | Explicitly requests `nightly` in `release-snapshot.mjs`. Other nonempty values, including `stable` and `development`, publish nothing. When unset or empty, the event selects development snapshots. `release.mjs` selects stable releases through its bump argument. |
| `HSQ_RELEASE_ROOT`, `CEZ_RELEASE_ROOT` | Repository root containing the package manifests that `release.mjs` reads and stamps. |
| `HSQ_SNAPSHOT_ROOT`, `CEZ_SNAPSHOT_ROOT` | Repository root containing the package manifests that `release-snapshot.mjs` reads and stamps. |
| `HSQ_ALLOW_TEST_SPAWN`, `CEZ_ALLOW_TEST_SPAWN` | Test harness opt-in for real agent process spawning. Leave unset outside tests. |
| `HSQ_ARTIFACTS_DIR`, `CEZ_ARTIFACTS_DIR`, `HSQ_HANDOFF_FILE`, `CEZ_HANDOFF_FILE`, `HSQ_TASK_ID`, `CEZ_TASK_ID`, `HSQ_PROJECT_ROOT`, `CEZ_PROJECT_ROOT` | Internal task paths and identity generated by the controller. Do not configure them. |
| `HSQ_TOOL_SOCKET`, `CEZ_TOOL_SOCKET`, `HSQ_TOOL_TOKEN`, `CEZ_TOOL_TOKEN`, `HSQ_TOOL_CLIENT`, `CEZ_TOOL_CLIENT` | Internal tool transport authority and running tool-client module URL generated for each session. Do not configure or copy them. |
| `HSQ_AUTOSAVE_OWNER`, `CEZ_AUTOSAVE_OWNER` | Internal process attribution markers. Do not configure them. |
| `HSQ_URL`, `CEZ_URL` | Cockpit origin for host `hsq task` and operator `hsq discover` (e.g. a hosted `HSQ_REMOTE`, `CEZ_REMOTE` cockpit). Unset, they find the local cockpit serving this checkout on ports 4321–4370. Inside a task (`HSQ_TASK_ID`/`CEZ_TASK_ID` or session env), `hsq task` binds strictly to the task's private session controller and refuses `--url`/`--repo`; `hsq discover` does the same whenever `HSQ_DELEGATION_URL` or `HSQ_DELEGATION_TOKEN` (`CEZ_*` fallbacks) is set. |
| `HSQ_MCP_TOKEN`, `CEZ_MCP_TOKEN` | Optional static bearer token for `POST /api/v1/mcp` (hearsay-tools/squawk#4402), for container or systemd deploys alongside per-port tokens managed via `hsq mcp token`. Unset (with no per-port token file), `/api/v1/mcp` returns `404`. Always stripped from child agent and preview environments (including under `HSQ_AGENT_ENV_FULL=1`) and redacted from transcripts. |
| `HSQ_COCKPIT_URL`, `CEZ_COCKPIT_URL`, `HSQ_PROJECT_ID`, `CEZ_PROJECT_ID` | Set by the cockpit in every agent's environment once it listens: the bound origin and the run's project. `hsq automation` calls that address; a headless `hsq run` sets neither. Do not configure them. |
| `HSQ_DRY_RUN=1`, `CEZ_DRY_RUN=1` | Use bundled mocks for all five agent backends — the cockpit works offline for demos and development. Explicit backend binary overrides still win. |
| `HSQ_AGENT_MODELS_LOCKED=1`, `CEZ_AGENT_MODELS_LOCKED=1` | Globally lock each runner to the model configured in its native Claude/Codex/OpenCode settings while keeping runner selection available. Exact `1` also delegates authentication and provider enablement to those native agents, so Squawk skips its credential probes and provider-disable preferences. Existing Squawk presets are preserved but ignored, and an environment change requires a restart. The config-file equivalent is `"modelsLocked": true` in global `<config>/config.json` or one repository's `.ai/squawk/config.json`; config-file locks do not disable provider checks. |
| `HSQ_APPROVAL_GATE=1`, `CEZ_APPROVAL_GATE=1` | Opt into Claude's interactive approval UI; by default, unapproved tools are denied without interrupting the run. Ignored when `HSQ_CLAUDE_PERMISSION_MODE`, `CEZ_CLAUDE_PERMISSION_MODE` is a recognized value (`dontAsk`, `acceptEdits`, or `bypass`). |
| `HSQ_CLAUDE_PERMISSION_MODE`, `CEZ_CLAUDE_PERMISSION_MODE` | Claude agent-run permission flag: `dontAsk` (default), `acceptEdits`, or `bypass`. `bypass` passes `--dangerously-skip-permissions` and omits `--permission-mode`. Unset or unknown keeps today's `dontAsk` / `HSQ_APPROVAL_GATE`, `CEZ_APPROVAL_GATE` path. Provider verification commands are never given this flag. |
| `HSQ_CLAUDE_SETTING_SOURCES`, `CEZ_CLAUDE_SETTING_SOURCES` | When set, Claude agent runs also pass `--setting-sources <value>` (e.g. `user,project,local`). Unset or empty omits the flag. Provider verification is never given this flag. |
| `HSQ_ARCHIVE_ON_MERGE=1`, `CEZ_ARCHIVE_ON_MERGE=1` | Archive settled task families after all associated pull requests merge. Off by default; only `1` enables this environment default. Saved project settings override global Tasks settings, which override the environment. Runs in the background while the cockpit is open, including unopened projects, without starting agents. Unarchive preserves restored tasks until a later merge. |
| `HSQ_AUTOMATIONS=0`, `CEZ_AUTOMATIONS=0` | Disable **automations** (GitHub polls and schedules). On by default; only the exact value `0` disables them. Unset, empty, `1` and other values keep them on. The Automations view and agent schedule tools are available by default. New automations start paused; each enabled automation launches an ordinary task per match or occurrence while Squawk is open. Schedules need no GitHub remote. With `0`, nothing polls or fires, automation endpoints answer `409`, and the nav item and schedule tools are hidden. Read at boot: restart after changing it. Existing enabled definitions resume after an upgrade unless you set `HSQ_AUTOMATIONS=0`, `CEZ_AUTOMATIONS=0` before restart. Definitions, receipts and high-watermarks are retained; unset the flag and restart to resume without migration. |
| `HSQ_PREVIEW=0`, `CEZ_PREVIEW=0` | Turn off **live preview** (experimental), which is on by default: agents register a dev server with the `squawk_preview_serve` tool, and the cockpit opens it in a headless Chromium on the host, docked next to the task. Turning it on starts nothing: Squawk first runs a registered command after you press Run and open, and starts or downloads Chromium only when a preview opens. Agents can then use `squawk_preview_stop({ port, restart?: boolean })` to stop or restart their own Squawk-started server with that unchanged approval; changed command, cwd or path needs Run and open again. Adopted servers cannot be stopped by this tool. Each agent session also gets `HSQ_PREVIEW_CDP_URL`, `CEZ_PREVIEW_CDP_URL`, a cockpit address through which it drives the same browser (`agent-browser --cdp "$CEZ_PREVIEW_CDP_URL" --pin-tab …`) while you watch; Chromium itself opens no debug port. When a task settles (Review, Done, Failed or Cancelled), Squawk closes its browser and stops the servers it started; the pane says so and reopens only when you ask. `HSQ_PREVIEW` decides when it is set, else `CEZ_PREVIEW`; the value is not trimmed. Unset or exactly `1` is on; `0`, empty or any other value is off, so `HSQ_PREVIEW=` wins over `CEZ_PREVIEW=1`. Off, the tools are not listed, their routes and the preview WebSockets refuse, and `capabilities.preview` is `false`. Read once when the server starts, so restart after changing it; an agent profile's env cannot change it, and every agent gets the effective `1` or `0` under both names (`0` without the bundled Preview feature). |
| `HSQ_PREVIEW_NO_SANDBOX=1`, `CEZ_PREVIEW_NO_SANDBOX=1` | Launch the preview's Chromium with `--no-sandbox`. Off by default and never added automatically, not even for root or in a container; use it only where Chromium's sandbox cannot start, and only for pages you trust. Only the exact value `1` applies. Read at boot. |
| `HSQ_LIVE_TRACE=/abs/path.ndjson`, `CEZ_LIVE_TRACE=/abs/path.ndjson` | Diagnostic for cockpit e2e flakes. The WebSocket hub writes one NDJSON line per topic attach, snapshot and publish (with a 200-character payload preview) to this file and `<path>.1` in turn, at most 10 MB each, emptied at boot. Payload previews can hold run titles, so use it only in test environments; the cockpit e2e fixtures set it. Unset by default: no trace. A relative path logs a warning and traces nothing. Read at boot. |
| `HSQ_AUTOSAVE=1`, `CEZ_AUTOSAVE=1` | Re-enable the periodic (90 s) autosave commit in task worktrees. Off by default (open-mercato/cezar#471) — turn-end and pre-PR flushes always run, so branches still end complete. Every autosave names its trigger in the commit subject (`cezar autosave (periodic)` vs `(turn end)` / `(run finalize)` / `(pre-PR)`), so the flushes you keep are distinguishable from the timer you disabled. The turn-end / run-finalize flushes and the timer commit only while HEAD is the task's own `cez/<id8>` branch; on a branch the agent checked out they leave the work uncommitted, and the closing flush says so in the handoff's Squawk records block, not its Progress log (hearsay-tools/cezarion#1004, hearsay-tools/cezarion#1809). A turn-end / run-finalize commit is reported there too, with its `git reset --soft` fold-back command, and the timer's commits share one line per run of consecutive periodic commits (count, first and latest sha), with no cockpit note. Draft-PR publish refuses while HEAD is not on the task branch and names both branches; its pre-PR flush commits only onto that branch (hearsay-tools/squawk#1110). |
| `HSQ_CLAUDE_BIN=/path/to/claude`, `CEZ_CLAUDE_BIN=/path/to/claude` | Override the Claude executable for model discovery and execution. A set `HSQ_CLAUDE_BIN` wins over `CEZ_CLAUDE_BIN`; an explicit binary argument wins over both. |
| `HSQ_CODEX_BIN=/path/to/codex`, `CEZ_CODEX_BIN=/path/to/codex` | Override which `codex` binary is used. |
| `HSQ_OPENCODE_BIN=/path/to/opencode`, `CEZ_OPENCODE_BIN=/path/to/opencode` | Override which `opencode` binary is used. |
| `HSQ_ANTIGRAVITY_BIN=/path/to/agy`, `CEZ_ANTIGRAVITY_BIN=/path/to/agy` | Override the Antigravity CLI executable. Unset, Squawk runs the CLI installed from Settings → Agents, then `agy` or `antigravity` on PATH. The override must be the CLI: its `--help` lists `acp`. |
| `HSQ_PI_BIN=/path/to/pi`, `CEZ_PI_BIN=/path/to/pi` | Override which `pi` binary is used. |
| `HSQ_OMP_BIN=/path/to/omp`, `CEZ_OMP_BIN=/path/to/omp` | Override which `omp` (Oh My Pi) binary is used. |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `PI_CODING_AGENT_DIR`, `OMP_PROFILE` | The agents' **own** variables, honoured where the vendor documents one. Setting one moves that agent's **default account** — the config folder (for omp, the profile) Squawk discovers. A *second* login of the same CLI is deliberately not an environment setting, since one process-wide value cannot differ per project: add it under **Settings → Agents** and pick it per project. |
| `HSQ_BROWSE_ROOT=~/`, `CEZ_BROWSE_ROOT=~/` | Default root for **Add project → Open local folder…**. The picker cannot navigate above it; a saved workspace value overrides the environment default and must name an existing folder. |
| `HSQ_PROJECTS_DIR=~/squawk/projects`, `CEZ_PROJECTS_DIR=~/squawk/projects` | Default destination for **Clone from GitHub** and **New project**. Saved workspace settings override it, and missing directories are created recursively. |
| `HSQ_PROJECT_WARMUP=0`, `CEZ_PROJECT_WARMUP=0` | Prepare each registered project only when it is first opened. By default the cockpit prepares every other registered project in the background once it listens, one at a time, most recently opened first: the run store opens and interrupted runs resume, so the first click on a project does not wait. A project another live cockpit serves is skipped. |
| `HSQ_AUTONOMOUS_DEFAULT=0`, `CEZ_AUTONOMOUS_DEFAULT=0` | Seed the New Task Autonomous default (`0` or `1`). Without a seed, skills default on and workflows off; a saved global Resources setting overrides it. |
| `HSQ_WORKTREE_DEFAULT=1`, `CEZ_WORKTREE_DEFAULT=1` | Seed the New Task Worktree default (`0` or `1`). Without a seed, eligible runs default on; a saved global Resources setting overrides it. |
| `HSQ_DISABLE_REPO_LOCK=1`, `CEZ_DISABLE_REPO_LOCK=1` | **Dangerous escape hatch:** allow any run executing in the repository root — an explicit `worktree=false` run, non-Git degradation, or a continuation whose worktree cannot be restored — to proceed without Squawk’s repository-root lease. Agents can overwrite each other’s files or Git state; isolated worktree runs are unaffected. Off by default; only the exact value `1` enables it. |
| `HSQ_HIDE_TOKEN_USAGE=1`, `CEZ_HIDE_TOKEN_USAGE=1` | Hide raw input/output token counts throughout the browser cockpit while leaving backend-reported cost visible. Only the exact value `1` enables it; telemetry and API payloads are unchanged, and a restart is required after changing it. |
| `HSQ_HIDE_COST=1`, `CEZ_HIDE_COST=1` | Hide backend-reported monetary cost throughout the browser cockpit while leaving raw input/output token counts visible. Only the exact value `1` enables it; telemetry and API payloads are unchanged, and a restart is required after changing it. |
| `HSQ_HIDE_TOKEN_METRICS=1`, `CEZ_HIDE_TOKEN_METRICS=1` | Legacy master switch that hides both token usage and cost. It takes precedence over the two independent flags; only the exact value `1` enables it, payloads are unchanged, and a restart is required. |
| `GITHUB_TOKEN` | Fallback for GitHub reads/PRs when `gh` isn't authenticated. |
| `HSQ_HOME=/path/to/home` (`CEZ_HOME` fallback) | Selects `config/`, `state/`, `data/`, `cache/`, and `run/` below this directory. With neither set, uses the [platform roots](migration.md#home-directories). A non-default `CEZ_HOME` keeps its permanent one-root fallback; an explicit legacy-default `CEZ_HOME` uses the platform roots. Both home locators are removed from child environments. |
| `HSQ_ENV_PASSTHROUGH=A,B`, `CEZ_ENV_PASSTHROUGH=A,B` | Forward these extra host env vars to spawned agents. `CEZ_HOME` and `HSQ_HOME` are always removed, including in full-env mode. By default agents get a least-privilege env (safe shell/toolchain vars + the backend's own auth + `GITHUB_TOKEN` + `HSQ_*` and matching `CEZ_*` aliases), not your full environment — use this to add a var an agent needs. A dev server live preview starts gets the same env without the backend's auth and `GITHUB_TOKEN`, plus these names. |
| `HSQ_AGENT_ENV_FULL=1`, `CEZ_AGENT_ENV_FULL=1` | Escape hatch: give spawned agents, and dev servers live preview starts, the full host environment except `CEZ_HOME` and `HSQ_HOME` (pre-hardening behavior). Off by default; only set it if you understand that this hands every host secret to the agent process. |
| `HSQ_AGENT_TMPDIR=0`, `CEZ_AGENT_TMPDIR=0` | Stop giving each task its own temp directory and hand agents the host `TMPDIR` again (pre-open-mercato/cezar#785 behavior). On by default: every run gets `TMPDIR`/`TEMP`/`TMP` pointing at `.ai/cezar/t/<task-id8>` (`.ai/cezar/tmp/<task-id>` before hearsay-tools/cezarion#1022), created and write-probed before the agent spawns, kept across session close, Continue, a Squawk restart and a host reboot while the task is live (a restart that recovers an interrupted turn keeps it too, hearsay-tools/squawk#3909; only the `cez-agent-…` fallback below sits in the system temp dir, which a reboot can clear), and reaped at terminal completion or history deletion (hearsay-tools/cezarion#515) — and kept short enough for unix-socket paths: a checkout so deep that `.ai/cezar/t/<task-id8>` would leave no room under the kernel's socket-path limit for Chromium's singleton socket resolves it to a `cez-agent-…` directory under the system temp dir instead (hearsay-tools/cezarion#387), with its location recorded so host temp-environment changes cannot move live scratch. The repo-local root `.ai/squawk/t/` holds an empty Git repository and a `package.json` with no `type`, so Git, ignore files and Node's module type stop there instead of at the checkout (hearsay-tools/squawk#5078, [what it does not stop](sdlc/ci.md#task-temp-directories)). So concurrent tasks stop sharing one directory and a task refuses to start rather than run against a temp directory that silently swallows its shell output (see Troubleshooting below). Only an exact `0` disables it, and it disables the whole thing — the pre-spawn check included, so this stays an escape hatch you can actually take. |
| `HSQ_AGENT_TMPDIR=/absolute/path`, `CEZ_AGENT_TMPDIR=/absolute/path` | Put every task's temp directory under this base instead of inside the checkout. Each task gets `<base>/cez-agent-<digest>`, private to the user (0700), with a marker that names its project, so several projects can share one base. Choose a base outside every Git repository; Squawk checks only that it is outside Squawk's own data directories. Then nothing above a task directory is a checkout: Git finds no repository, ignore files do not apply and Node finds no `package.json`, as in `/tmp` ([why this matters](sdlc/ci.md#task-temp-directories)). Squawk creates the base when it is missing and writes no Git repository or `package.json` there. The base may be at most 35 bytes long, so the task directory stays inside the unix-socket path limit; a longer base fails the task with an error that names the variable, and a base that refuses a write fails it with `agent temp directory is not writable: …`; Squawk does not fall back to another location. While Squawk cannot read or search the base (for example a base with mode 000), it cannot prove which directories under it are its own. Until the base is readable again or the setting changes, it refuses to continue a task or to start a worker (`ownership or termination … is not proven`), it keeps the temp directory of a task that ends, and deleting task history waits. Startup cleanup still removes leftover directories outside the base. The base must be outside every Squawk data directory (`.ai/squawk/`), or the task fails with the same named error. A task that already has a temp directory keeps it; the base applies to tasks that start after it is set. Choose a base that survives a reboot (for example below `~/.cache`) when live tasks must keep their files across one. Startup cleanup looks for leftover directories under the base that is set now; after the base changes, a task's directory under the old base goes when the task ends, and one whose task record is already gone stays until that base is set again. A task directory is tied to the project folder's path: after the folder moves, a live task cannot continue with its directory under the base ([hearsay-tools/squawk#5240](https://github.com/hearsay-tools/squawk/issues/5240)). Any value other than `0` or an absolute path fails the task with the same named error. |
| `HSQ_REDACT_SECRETS=0`, `CEZ_REDACT_SECRETS=0` | Disable scrubbing of credential values/token shapes from the on-disk state (the NDJSON transcript and the free-text fields of the run records in `runs.db`). On by default; leave it on. Controller-generated delegation tokens are always scrubbed. Best-effort defense-in-depth, not a guarantee: it catches known token shapes and the values of your own secret-named env vars, so a credential in neither category can still get through. |
| `HSQ_TITLE_UPDATES=0`, `CEZ_TITLE_UPDATES=0` | Turn off the live task-title refresh (namer re-runs on each turn end). The Settings → Agent defaults toggle overrides this default. |
| `HSQ_AUTONAME=0`, `CEZ_AUTONAME=0` | Disable ALL LLM task naming (creation + live) — titles stay heuristic (`437: /om-auto-review-pr`). Under `HSQ_DRY_RUN=1`, `CEZ_DRY_RUN=1` naming is already off unless forced with `HSQ_AUTONAME=1`, `CEZ_AUTONAME=1`. |
| `HSQ_REVIEW_GATE=1`, `CEZ_REVIEW_GATE=1` | Turn ON the optional diff-first review gate (open-mercato/cezar#489): a successful, non-autonomous run with changes parks at `review` (Accept / Send back / Draft PR) instead of finishing. Off by default — changed runs settle to `done` with the diff left in the worktree. Only `1` enables. The Settings → Agent defaults toggle overrides this; autonomous runs always skip it. |
| `VITE_HSQ_API_BASE=http://localhost:4321`, `VITE_CEZ_API_BASE=http://localhost:4321` | **Build time only**, and only when the cockpit bundle is deployed apart from the service it talks to. Empty (the default) means "the origin that served this page", which is right for both normal cases: the CLI serves the bundle itself, and `npm run dev` proxies `/api` to the local service. A deployment that must be configured without a rebuild can put `<meta name="cez-api-base" content="…">` in the served HTML instead, which wins over this. |
| `VITE_HSQ_E2E=1`, `VITE_CEZ_E2E=1` | **Build time only.** The cockpit e2e suite sets this when it builds the bundle it drives. It pins `useNow` and every `refetchInterval` so a wait cannot span a 30s tick or a 4s poll. Leave unset for production. |

### Troubleshooting: the agent's shell returns nothing

**Symptom.** A task on the Claude backend keeps working, but every shell command
comes back with no output and a spurious non-zero exit status — `echo hello`
included. Redirecting into a file inside the worktree still produces the right
content, so the commands genuinely run; only the *capture* is lost. Codex tasks
on the same machine are unaffected, because that backend streams over stdio
pipes instead of round-tripping a command's output through a temp file.

**Diagnosis.** The temp directory the agent was given is out of space or out of
quota. One line tells you:

```bash
echo probe > "${TMPDIR:-/tmp}/probe"   # "Disk quota exceeded" / "No space left on device"
df -i "${TMPDIR:-/tmp}"                # a tmpfs can exhaust inodes long before bytes
```

Under quota the file is *created* and the write then fails, so the backend reads
back a zero-byte capture file and hands the agent an empty result.

**Fix.** Since open-mercato/cezar#785 Squawk gives each task its own `TMPDIR` under
`.ai/cezar/t/<task-id8>` and write-probes it before spawning, so a broken temp
directory fails the task with `agent temp directory is not writable: …` on the
task thread instead of corrupting its work. If you see that error, free space on
the disk holding the repo, or set `HSQ_AGENT_TMPDIR=/absolute/path` to a base on a
disk with space, which keeps the per-task directory. The base applies to tasks
that start after it is set; a task that already has its directory keeps it. `HSQ_AGENT_TMPDIR=0` (`CEZ_AGENT_TMPDIR` fallback) turns the whole mechanism off —
per-task directory and pre-spawn check alike — and hands agents the host
`TMPDIR` again, which is the way out if the check itself is wrong on your
platform.

### Troubleshooting: tools inside a task fail with a socket-path error

**Symptom.** Inside a task, `npm install`, `npm run typecheck`, or another tool
dies with `listen EINVAL` or a "socket path too long" / `ENAMETOOLONG` error —
with `TMPDIR=/tmp` set by hand, the same commands succeed. Tools like `tsx` bind
*named* unix sockets under `TMPDIR` (its IPC server builds
`<tmpdir>/tsx-<uid>/<pid>.pipe`), and the kernel caps a socket path at 104–108
bytes — a temp directory near that length leaves no room for the name.

**Fix.** Since hearsay-tools/cezarion#387 Squawk keeps each task's temp directory short
enough for these sockets: at most 58 bytes since hearsay-tools/cezarion#1022, which
leaves room for Chromium's `<tmpdir>/org.chromium.Chromium.XXXXXX/SingletonSocket`
on macOS's 104-byte limit. The repo-local directory is `.ai/cezar/t/<task-id8>`
(the first 8 characters of the task id), short enough for ordinary checkouts such
as `/home/<user>/projects/<repo>`. A checkout deep enough to push it past the limit
gets a short `cez-agent-…` directory under the system temp directory instead —
still per-task, still write-probed before the agent spawns, still reaped when the
run ends.
`HSQ_AGENT_TMPDIR=0` (`CEZ_AGENT_TMPDIR` fallback) reverts the whole mechanism to the host `TMPDIR`.

---
