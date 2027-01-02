<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="packages/web/public/cezarion-mark-dark.svg">
  <img src="packages/web/public/cezarion-mark-light.svg" alt="Squawk logo" width="96" height="96">
</picture>

# Squawk

**Run and orchestrate parallel AI coding agents from one local cockpit.**

Queue tasks across your repositories, run agents in separate Git worktrees by default, watch every tool call and diff live in the browser, and land changes on your terms. Works with **Claude Code, Codex, and Antigravity** (plus experimental **OpenCode and pi**, and **OMP** with [its plugin](https://github.com/hearsay-tools/squawk-plugin-omp)) using your existing CLI logins and `gh` auth. No Squawk account, no cloud backend, and no external database.

[Quick start](#quick-start) · [A look inside](#a-look-inside) · [Why Squawk](#why-squawk) · [The important pieces](#the-important-pieces) · [Supported agents](#supported-coding-agents) · [Cockpit tour](#cockpit-tour) · [Server & mobile](#hosting-on-a-server-and-using-your-phone) · [CLI, MCP & plugins](#terminal-cli-mcp-and-plugins) · [Docs](#documentation)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node 24.21.0+](https://img.shields.io/badge/Node-24.21.0%2B-339933)
![Zero config](https://img.shields.io/badge/config-zero-success)
![Embedded SQLite](https://img.shields.io/badge/database-embedded%20SQLite-success)

</div>

---

```bash
cd your-repo
npx -p @hearsay-tools/squawk hsq   # opens the cockpit at http://localhost:4321
```

That is the entire setup. Squawk discovers the agent CLIs you already use, reads GitHub through your `gh` login, and keeps project state in `.ai/squawk/` (embedded SQLite `runs.db`, append-only NDJSON event logs, and a notes folder for each task).

---

## A look inside

Click any image to view it full size.

| Orchestrate parallel agents | Watch a run live |
|:--:|:--:|
| [![The Tasks view with running and queued tasks](docs/screenshots/task-view.png)](docs/screenshots/task-view.png) | [![A running task streaming agent text, tool calls and test output](docs/screenshots/live-run.png)](docs/screenshots/live-run.png) |
| *Queue tasks in isolated worktrees with live status, diffs, and memory use.* | *Stream agent text, tool calls, test output, tokens, and attachments in real time.* |
| **Workflow builder** | **GitHub, one click away** |
| [![The workflow builder](docs/screenshots/workflow-builder.png)](docs/screenshots/workflow-builder.png) | [![The GitHub tab](docs/screenshots/github-issues.png)](docs/screenshots/github-issues.png) |
| *Chain agent steps, skills, and shell checks into portable YAML.* | *Browse open issues and PRs through your `gh` login and launch tasks in one click.* |

---

## Why Squawk

Most AI coding tools make you pick between a terminal CLI you cannot see into once it runs, and a hosted cloud service that wants your code and API keys. Squawk gives you a local third option: your agents run on your own machines under your existing subscriptions, while a browser cockpit orchestrates the queue and shows everything they do.

- **Zero config, local-first.** Run one command in any repository. No setup wizard, API keys, or database server. Missing tools degrade cleanly instead of blocking startup.
- **Parallel worktrees, queued backlog.** By default, each Git task gets a separate worktree and branch. You can also run a task in the project checkout. Queue as many tasks as you want and let Squawk drain them in order.
- **Live visibility and steering.** Stream text, tool calls, diffs, tokens, and cost as they happen. Send follow-up notes mid-run, answer structured question cards, or resume any finished or failed session later.
- **Mix and match agents.** Use Claude Code, Codex, Antigravity, OpenCode or pi, or add a runner with a plugin. Pick a default per project, override per task, or mix different agents across steps in one workflow.
- **Always-on server and mobile cockpit.** Run Squawk on a VPS or home server to keep agents working while your laptop is closed, drive it from your phone's browser, or connect extra build machines over SSH from one cockpit.

---

## Quick start

**Prerequisites:**
- **Node.js 24.21.0+**
- At least one logged-in agent CLI (`claude`, `codex`, `opencode`, or `pi`) — or install the **Google Antigravity CLI** directly from **Settings → Agents** after starting the cockpit.
- Optional: `git` (for worktrees and diffs) and `gh` (for GitHub issues, PRs, and CI waits).

**Start the cockpit:**

```bash
cd your-repo
npx -p @hearsay-tools/squawk hsq
```

Or install it globally once:

```bash
npm i -g @hearsay-tools/squawk
hsq
```

Open `http://localhost:4321`, describe a task, pick a workflow or skill, and click **Start**.

**Other common commands:**

```bash
hsq run "add a --json flag to the export command"   # run one task headless in the terminal
hsq init                                            # scaffold .ai/squawk/ with an example workflow
hsq --port 4322                                     # run a second repo on another port (or --port 0)
```

> **Want to explore without an agent login?** Run `HSQ_DRY_RUN=1 npx -p @hearsay-tools/squawk hsq` to try the full cockpit offline with bundled mock agents.

> **Upgrading from Cezarion?** Read the [migration guide](docs/migration.md) before moving a server or custom-home install. Use the pinned migration commands before upgrading an unmoved project. Only `hsq` and `HSQ_*` settings are supported.

---

## How it works

```text
   you describe a task (cockpit, GitHub issue, automation, or CLI)
         │
         ▼
   ┌──────────────────┐   optional: Plan first → AI drafts steps you approve
   │     workflow     │   (agent steps + shell checks + bounded onFail retries)
   └──────────────────┘
         │
         ▼
   ┌───────────────────────────────┐     ┌──────────────────────────────────┐
   │  isolated git worktree        │     │  your local agent CLI            │
   │  own branch (cez/<id8>)       │◄───►│  claude · codex · antigravity ·  │
   │  runs in parallel, queued     │     │  opencode · pi                   │
   └───────────────────────────────┘     └──────────────────────────────────┘
         │  live text · tool calls · diffs · waits · tokens · cost
         ▼
   ┌──────────────────┐   live stream    ┌──────────────────────────────────┐
   │   .ai/squawk/    │ ───────────────► │  browser cockpit (:4321)         │
   │ SQLite · NDJSON  │                  │  Tasks · Activity · GitHub ·     │
   │ · Markdown       │                  │  Automations · Workflows · Git   │
   └──────────────────┘                  └──────────────────────────────────┘
                                                       │
                                           inspect diff · answer questions ·
                                           send follow-up · open draft PR
```

---

## The important pieces

### 1. Tasks, worktrees, and the queue

A **task** is the basic unit of work. Every task moves through a clear lifecycle (`queued → running → waiting → review / done / failed / cancelled`), streams its full transcript, tracks tokens and cost per step, and accepts pasted or dropped attachments (screenshots, PDFs, `.txt`, `.md`).

- **Isolated worktrees:** By default, a Git task gets its own worktree and branch (`cez/<id8>`). Project mode uses your checkout instead. A [shared worker](docs/workers.md#shared-workspace) uses its parent’s directory and can edit the same files.
- **Persistent queue:** Start as many tasks as you want. Squawk runs up to `maxParallel` at once across all projects (default `2`) and queues the rest in order — even across a cockpit restart.
- **Autonomous mode:** Turn on **Autonomous** for fire-and-forget runs that finish without pausing to ask questions.
- **Built-in guardrails:** Squawk samples CPU and peak memory per task (with an optional memory ceiling that pauses runaway runs so the queue keeps moving), retains only the last `10` finished worktrees on disk while keeping their branches recoverable, and sweeps merged local branches automatically.

### 2. Workflows and native skills

The built-in `quick-task` workflow runs a single agent step with zero setup. When you want repeatable multi-step pipelines, write a short YAML file in `.ai/squawk/workflows/`, build one visually in the **Workflows** view, or click **Plan first** to have an agent draft a chain for you to edit before starting.

Workflows can mix agent steps and shell checks, pick different runners or effort levels per step, and loop back on failure with the failing test output attached:

```yaml
name: implement-and-review
description: Implement with one agent, cross-review with another, and verify with tests.
steps:
  - id: implement
    name: Implement
    prompt: "{{task}}"
    runner: codex
    effort: medium
  - id: review
    name: Cross-review
    prompt: "Review the diff for: {{task}}. Fix real issues only."
    runner: claude
    effort: high
  - id: verify
    name: Verify
    command: "npm test"
    onFail:
      retry: implement
      max: 2
```

**Periodic work in one session:** An agent can set a timer, do its work at each wake-up, and set the next one. Timers can wait up to 7 days. Set `wakeLimit` in the workflow, the project or the task to choose [how many times timers may wake it](docs/waits.md#timer-wake-up-limit).

**Runner-native skills:** Squawk does not invent a separate skill format or copy skills behind your back. It reads the native skill catalog reported by the selected runner and account, lets you pick a skill for a task or workflow step (or trigger it with `/skill-name`), and displays a read-only inventory in the **Skills** view.

### 3. Interactive questions, smart waits, and long jobs

Agents should not waste tokens polling CI or get stuck waiting for a reply. Squawk gives agents structured ways to pause and resume cleanly:

- **Questions (`Needs you`):** An agent can open a question card with choices or a free-text box. The run pauses until you answer in the cockpit or via CLI.
- **PR and timer waits:** Agents can watch a pull request's required CI checks, wait for a PR to merge (or wake on merge conflicts), or schedule a check-back timer. The task parks in `waiting` and wakes automatically when the event resolves.
- **Long background jobs (`hsq job`):** Agents can start long test suites or benchmarks that keep running after a shell call or session ends, then wake when the process exits.

Read more: [Waiting for PR checks, merges and timers](docs/waits.md) · [Long commands and task files](docs/task-files.md)

### 4. Reviewing, steering, and landing changes

Squawk never merges code without your explicit opt-in. Every task with changes gives you full visibility and control:

- **Inspect everything:** Review the live **Changes** diff, **Commits**, worktree **Files**, and any published HTML **Reports** or file snapshots (`hsq artifact publish`) directly in the cockpit.
- **Steer or continue:** Send follow-up instructions into a live session, continue a finished or failed task with preserved session context, or jump straight into your local terminal (`claude --resume` / native CLI resume).
- **Safe landing controls:** Push a draft PR in one click using your `gh` login. Optionally enable the **Review gate** (hold changes in `review` until accepted), **Auto-merge PR** (merge after Done only when current-head CI and GitHub rules pass), or **Archive when done / on merge**.

Read more: [Reviewing task files](docs/task-files.md) · [Configuration](docs/configuration.md)

### 5. Owned workers and task messaging

Complex tasks do not have to run inside one giant context window:

- **Owned workers:** A task can spawn its own tracked worker tasks — in isolated worktrees or in a shared workspace — on the same or a different runner and model (for example, delegating a parallel fix or a focused code review), wait for them, collect their results, and clean them up.
- **Task messaging:** Root tasks in the same project can exchange structured requests, replies, and progress updates (`hsq message`). The **In flight** list shows live activity and what each task waits for.

Both **Allow Squawk workers** and **Allow task messaging** are on by default and can be toggled per task.

Read more: [Owned workers](docs/workers.md)

### 6. Automations (GitHub polls and schedules)

Turn recurring maintenance and triage into hands-off tasks:

- **GitHub polls:** Watch a repository for opened issues, opened PRs, or label changes — filtered by labels, authors, or assignees — and launch a task for each match.
- **Schedules:** Launch tasks daily, on weekdays, weekly, every N hours, or schedule a one-time task to start later.

New automations always start **paused**. Preview a GitHub poll before enabling it to see what matches; receipt tracking prevents duplicate launches.

### 7. Multiple projects and remote hosts

- **One cockpit for every repo:** Register multiple local repositories in one `hsq` instance, organize them with tags, and monitor everything from **All tasks** and **Activity**.
- **Remote execution hosts (`hsq host`):** Connect extra Linux or macOS machines over SSH tunnels. Each remote host runs its own full Squawk server, worktrees, and CLI logins while you browse projects, launch tasks, and search across all hosts from one cockpit.

```bash
hsq host add build-box --label "Build Box"
hsq host test build-box
hsq host list
```

---

## Supported coding agents

Squawk probes your installed CLIs on startup and discovers available models directly from each CLI (no hardcoded model lists). You can also add multiple named accounts per runner under **Settings → Agents** and handle usage-limit holds cleanly per account.

| Agent | CLI / Setup | Status | Highlights |
|---|---|---|---|
| **Claude Code** *(default)* | [`claude`](https://github.com/anthropics/claude-code) | Stable | Headless `stream-json`, per-tool allowlists, interactive approval option, terminal resume |
| **Codex** | [`codex`](https://github.com/openai/codex) | Stable | Native `codex app-server` JSON-RPC, network restriction option, effort levels |
| **Antigravity** | Install in **Settings → Agents** (or `agy` on `PATH`) | Stable | ACP stdio transport, Google sign-in or `GEMINI_API_KEY`, thought-level effort options |
| **OpenCode** | [`opencode`](https://opencode.ai) | Experimental | Local server + SSE stream, broad model/provider support including local/open models |
| **pi** | [`pi`](https://github.com/badlogic/pi-mono) | Experimental | Persistent RPC JSONL, `provider/model` selection including open/local models |
| **OMP** | [Plugin](https://github.com/hearsay-tools/squawk-plugin-omp) | Experimental | Oh My Pi through its SDK. Install the plugin to add it |

Inspect the host catalog from the terminal at any time:

```bash
hsq discover runners
hsq discover models --runner=codex
```

---

## Cockpit tour

The cockpit is a pre-built React app served directly from the package — no build step and no dev server — with dark/light themes, real-time streaming updates, and a `⌘K` command palette.

One bar has the project switch, the pages of your tasks, search, **New task**, which opens beside the page, and the **Ground** menu:

| In the bar | Page | Key |
|---|---|---|
| **Tower** | Needs you: the decisions that wait for you | `1` |
| **In flight** | Working: the tasks that run or hold | `2` |
| **Hangar** | Finished tasks | `3` |
| **Intake** | GitHub, for a project on GitHub | `4` |
| **Ground** | Every other page: Git, Skills, Workflows, Tools, Settings and the pages of plugins. The theme and the version are there too. | `Esc` leaves the page |

`P` opens the project switch and `C` starts a task. Beside a thread, `[` opens and closes the task list, and `J` and `K` open the next and the previous task. On Hangar, `J` and `K` open the next and the previous unread result, and `E` archives it.

| View | What you do there |
|---|---|
| **Tasks** | Create, queue, watch, and steer tasks. Inspect live transcripts, attachments, **Changes**, **Commits**, **Files**, and **Reports**, open draft PRs, or resume in terminal. |
| **All tasks** | View every registered project's (and connected host's) tasks in one filterable table grouped by project, tag, status, or workflow. |
| **Activity** | Live graph of what active tasks and workers are doing or waiting on right now, plus open messages and requests between tasks. |
| **Git** | Check branch status, diff vs `HEAD`, recent commits, and choose the base branch that worktrees fork from and PRs target. |
| **GitHub** | Browse open issues and PRs via your `gh` login and launch an agent task straight from an issue. |
| **Automations** | Create, preview, pause, enable, and monitor GitHub polls and recurring schedules. |
| **Skills** | Browse the read-only inventory of native skills reported by the active runner and account. |
| **Workflows** | Build workflows visually by drag-ordering steps and skills, or import and export portable YAML. |
| **Reports** | Browse published HTML snapshots from tasks in the project and open them in a sandboxed side-by-side reader. |
| **Settings** | **Project settings:** agent defaults, agent config files, session context, worktrees, prompt templates. **Global settings:** appearance, preferences, parallel/memory resources, agent accounts & CLI installs, projects. |

---

## Hosting on a server and using your phone

Squawk listens on `localhost` by default. To keep an always-on coding cockpit on a VPS or home server, use the interactive server installer. [What it verifies](docs/server-install/README.md#available-providers) depends on your platform and proxy. Once HTTPS is configured, check the public login separately.

```bash
npx -p @hearsay-tools/squawk hsq server-install   --platform ubuntu-vps   # nginx + HTTPS + login + systemd
npx -p @hearsay-tools/squawk hsq server-deploy    --platform ubuntu-vps   # roll out a newer version
npx -p @hearsay-tools/squawk hsq server-uninstall --platform ubuntu-vps   # remove the server setup
```

Already running Traefik, Caddy, Dokploy, Coolify, or your own nginx? Pass `--external-proxy` to install only the service and front it with your own authenticated reverse proxy. macOS hosts can also use `--platform macosx-ngrok`.

**On your phone:** Open your HTTPS cockpit URL in Safari or Chrome and add it to your home screen. You get a responsive mobile layout with a tab bar, swipe actions, question cards, and diff review while agents keep running on your server.

Read more: [Remote access](docs/remote-access.md) · [Squawk on your phone](docs/mobile.md)

---

## Terminal CLI, MCP, and plugins

### Refer to a task by its Squawk code

Use the code beside the task title instead of copying a UUID. For example,
`hsq task status 0814` looks up task `0814` in the selected project. Keep the
leading zero. Codes belong to one project on one host. Use the task URL when
sharing a reference outside that project.

Type `@` in a prompt or reply to find a task or file. Use `@@` for tasks only.
A worker gets a suffix: `@0814.2` is a worker of `@0814`, and `@0814.2.1` is
its own worker. Mentioning a task does not send it a message or grant access.

Squawk assigns random four-digit codes, then uses longer codes when needed.
It never reassigns a deleted task’s code. Upgrades assign codes to unarchived
tasks and their ancestors. Other older archived tasks get a code when you
restore them or select them in the mention picker. Browsing does not assign one.

### Drive the cockpit from scripts (`hsq task`)

Every `hsq task` command returns meaningful exit codes and structured JSON (`brief` returns Markdown), making it easy to drive a running cockpit from shell scripts or bots:

```bash
id=$(hsq task start --task-file - <<'EOF' | jq -r .id
Add a --json flag to the export command and cover it with tests.
EOF
)
hsq task wait "$id" --timeout-seconds 900       # waits until done, review, needs you, or failed
hsq task status "$id"                           # status, attention state, branch, PR URL
hsq task brief "$id"                            # the agent's report and what Squawk knows, as Markdown
hsq task send "$id" 'Use the existing formatter'
hsq task result "$id" --diff
```

### Orchestrator MCP server (`hsq mcp`)

External MCP clients and multi-host orchestrators can drive Squawk over stdio (`hsq mcp`) or over bearer-authenticated Streamable HTTP (`POST /api/v1/mcp` using tokens created with `hsq mcp token create`), exposing `project_list` and `task_*` tools.

### Plugins (`hsq plugins`)

Extend Squawk on the host without forking core. Install a plugin package from git, npm, a folder or a tarball with `hsq plugins install <source>`, or drop a plain-JS plugin folder into `<config>/plugins/`. A plugin can register a custom runner, a git forge (such as self-hosted Forgejo or Gitea), an agent tool, a wait kind, a workflow step kind, or a CLI command. Squawk asks you to trust a package before its code runs. Run `hsq plugins` to inspect loaded plugins.

Read more: [Write a Squawk plugin](docs/plugin-guide.md) · [Plugin reference](docs/plugins.md)

---

## Release channels & updates

Squawk checks for a newer Stable release in the background. Open **Ground → Review updates** as an administrator to review the main cockpit, even when viewing a connected host. Squawk never installs or restarts anything. For a confirmed interactive npx launch in a supported POSIX shell, copy the exact command and run it manually in the named directory and shell environment. An exact pin stays in place. If Squawk cannot confirm how it started, check the original installation instead.

Select Nightly or Dev explicitly. To offer Dev, start this cockpit with `HSQ_ENABLE_DEV_CHANNEL=1`. For Stable and Nightly, Squawk checks only the npm registry record. For Dev, Squawk also checks the publication and registry provenance against the successful GitHub Actions run on `main`. It does not independently verify signatures or installed files. Restarting without the flag hides Dev and clears pending reviews, not the installed build. A lower build on another channel requires separate confirmation. Copy rechecks the build. Review again after a change or five minutes.

Manual npm commands do not depend on this setting:

| Channel | Command | Best for |
|---|---|---|
| **Stable** | `npx -p @hearsay-tools/squawk hsq` | Everyday work |
| **Nightly** | `npx -p @hearsay-tools/squawk@nightly hsq` | Trying what merged overnight (same CI gate as releases; feedback welcome in [Issues](https://github.com/hearsay-tools/squawk/issues)) |
| **Dev / PR preview** | `npx -p @hearsay-tools/squawk@dev hsq` | Testing a verified `main` build (PRs also get pinned preview tags from CI) |

Read more: [Publishing and preview builds](docs/publishing.md)

---

## Documentation

| Goal | Guides |
|---|---|
| Use Squawk | [Workers and messaging](docs/workers.md) · [Waits and questions](docs/waits.md) · [Files and reports](docs/task-files.md) · [Long commands](docs/task-files.md#long-commands) · [Mobile](docs/mobile.md) |
| Configure or extend | [Configuration and environment](docs/configuration.md) · [Workflows](docs/workflows.md) · [Session context](docs/context-injection.md) · [Write a plugin](docs/plugin-guide.md) · [Plugins](docs/plugins.md) |
| Operate a server | [Remote access and MCP](docs/remote-access.md) · [Installation options](docs/server-install/README.md#available-providers) · [Remote hosts](docs/remote-access.md#remote-execution-hosts-hsq-host) |
| Upgrade or recover | [Move from Cezarion](docs/migration.md) · [Recover run history](docs/run-history-recovery.md) |
| Contribute to Squawk | [Contributing](CONTRIBUTING.md) · [Local development and delivery](docs/development.md) |

---

## License

**MIT** © Patryk Lewczuk (original Cezar) and Wiktor Jarka (Squawk) — full text in [LICENSE](LICENSE).
