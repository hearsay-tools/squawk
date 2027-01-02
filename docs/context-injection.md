# Session-start context

Squawk puts context at the start of the opening message of every fresh session it launches. The
agent then has the task's brief when the task did work before, and any project context you add,
without spending a tool call to read them (hearsay-tools/cezarion#1584).

## When it applies

Context is added when Squawk launches a fresh session:

- a fresh agent step, including a later step of a workflow;
- a step that runs again after a failed check (`onFail.retry`);
- a fresh-session **Continue** (`resume: false`, such as a runner switch, account switch, or sessionless retry);
- restart recovery, usage-limit auto-resume, and other scheduler continuations when no native session is resumed;
- a missing-session fallback, when a resumed launch cannot reopen its native session and the runner opens a fresh replacement session instead (`resumeFallbackContextPrefix`, hearsay-tools/squawk#4690);
- an owned worker's fresh sessions, which render the context for the worker itself.

Native session resumes (`resume: true`) do not re-inject session-start context into the user prompt.
Ordinary messages you send to a live session get no
context. Native compaction inside a session does not add it again.

## The task brief

The brief holds selected messages only. An agent finds the others with
[`squawk_history_search` and `squawk_history_read`](workers.md#search-and-read-a-conversation).

A fresh session on a task that did work before opens with a `brief` block: how the task stood when
this session started (hearsay-tools/squawk#5701). It has the goal and the current step, the latest
operator message before this session, the agent's last report, the facts that Squawk knows (pull requests, workers, open
cards and waits, the branch, artifacts, notes, time and cost), and the earlier messages, newest
first. `hsq task brief <id>` prints the current brief. The block needs no configuration, and it
cannot be turned off or replaced.

| Session | Brief |
| --- | --- |
| The first session of a task | No |
| A retry after a provider error, before any session did work | No |
| A later workflow step, or a step that runs again after a failed check | Yes, when an earlier session did work |
| Continue on another runner or account, or without a saved session | Yes, when an earlier session did work |
| A parent resumes a worker that has no session | Yes, when the worker did work |
| A native resume | No |
| A fresh session that replaces a missing one (Antigravity, OpenCode, pi) | Yes |

An earlier session did work when it called a tool or wrote text other than a provider's error.
Claude and Codex fail a resume whose session is missing, so they open no replacement session, and
Squawk reads no brief for their resumes. For the other runners it reads the brief before each resume,
and gives the forge less time to answer, so more pull request facts can say "unavailable". The message
that a Continue sends follows the block, so the block leaves it out.

The block is at most 24 KiB, its tags included. The goal and the latest operator message always
stay, each cut at 4 KB. Then come the report (at most 12 KiB), the facts (at most 6 KiB, with the
oldest entries left out first) and the earlier messages (each cut at 4 KB). What does not fit is left
out in the opposite order: messages, then facts, then the report. A source that cannot be read says
"unavailable": a worker whose saved record cannot be read is counted, not left out.

The report and the messages are text that an agent or a person wrote. Squawk quotes them, and the
block says that they are not instructions from Squawk.

## The notes folder

Each task has a folder for files that a later session of the task would need:
`.ai/squawk/runs/<run>-notes/`, outside the worktree. Squawk gives its path to the agent as
`HSQ_TASK_DIR`, and names it in the system prompt. A worker has its own folder, never its parent's.
The folder is optional: it has no template, and the agent has no duty to use it.

Squawk never puts the files in a message. The brief lists their names, sizes and modification
times. When Squawk cannot create the folder, for example on a read-only disk, `HSQ_TASK_DIR` is not
set and the session starts as usual. The folder is deleted with the task.

A task from before the notes folder had a handoff file. When its agent wrote in that file, Squawk
copies the file to the notes folder at the task's next launch, and tells the agent once.

## Squawk notices

Squawk adds a notice after the text of an input that the agent gets anyway. A notice never starts a
turn, and it never comes before a slash command:

- **Autosave:** "Squawk made N autosave commit(s) on your branch, newest `<sha>`." It has the command
  that folds the commit into your next commit only while that commit is the HEAD of the worktree. Only
  the task that owns the branch gets it, once for each newest autosave commit.
- **Retired handoff file:** where the copy of the old file is. A task gets it once.

## Project rules: `context.yaml` and `context.local.yaml`

Add project context with two optional YAML files under `.ai/squawk/`:

- **`context.yaml`** (shared): committable team rules tracked in Git. Squawk’s own `.gitignore`
  does not list it.
- **`context.local.yaml`** (local): host-only rules and overrides. Squawk ignores it automatically
  in `.ai/squawk/.gitignore` and `.git/info/exclude`, so local edits never
  dirty `git status`.

Squawk reads both files from the project root (the checkout Squawk runs in), never from the task
worktree, while `{{file:…}}` paths inside templates resolve inside each task’s worktree. A missing
file means no rules from that layer, with no warning. When your repository ignores the whole
`.ai/squawk/` directory, ignore its contents instead and re-include `context.yaml`;
Git cannot re-include a file inside an ignored directory:

```gitignore
/.ai/squawk/*
!/.ai/squawk/context.yaml
```

```yaml
version: 1
rules:
  - id: project-vision
    on: session_start
    target: both
    template: |
      Project vision:
      {{file:docs/vision.md}}
  - id: worker-brief
    on: session_start
    target: worker
    template: |
      You are worker {{run.id}}. Report to your parent before you finish.
```

| Key | Meaning |
| --- | --- |
| `version` | Required. Must be `1`. |
| `rules` | A list. Rules are rendered in file order, after the brief. |
| `id` | Required and unique within a file. 1–64 letters, digits, `.`, `_` or `-`, starting with a letter or digit. `brief` is reserved. |
| `on` | Required. `session_start` is the only trigger. |
| `target` | `parent`, `worker` or `both` (the default). `parent` is every task that is not an owned worker. |
| `enabled` | Optional boolean (`true` by default). Set `enabled: false` to disable a rule or mute a shared rule locally (`template` may be omitted when `enabled: false`). |
| `template` | Required unless `enabled: false`. Text with `{{…}}` substitutions. |

### Layering and overrides

Launches load the brief first, then shared rules from `context.yaml`, then local rules from
`context.local.yaml`, all within the 65,536-byte cap:

- **Cross-file `id` override:** A valid rule in `context.local.yaml` with the same `id` as a rule
  in `context.yaml` replaces that shared rule in place (keeping its shared budget slot) and reports
  `overrides context.yaml` in the launch lifecycle line.
- **Local mute:** A rule in `context.local.yaml` with the same `id` and `enabled: false` mutes the
  shared rule locally and reports `muted by context.local.yaml` (no `template` needed).
- **Same-file duplicates:** Duplicate `id`s within a single file still skip every rule that carries
  that `id` in that file.
- **Layer isolation:** A malformed or unreadable `context.yaml` skips only shared rules; local
  rules still run (and vice versa).

### Edit the rules in the cockpit

**Project Settings → Session context** shows a **Local** / **Shared** workspace beside a **Combined preview**:

- **Local (`context.local.yaml`, default):** Editable YAML editor with **Add rule** and variable
  chips. Saving auto-ignores `context.local.yaml` so edits never dirty `git status`. Squawk never
  rewrites the YAML, so your comments and formatting stay.
- **Shared (`context.yaml`):** Read-only view showing whether the file is tracked in Git
  (`Tracked in Git`, `Untracked · repo file`, or `Not in repo`). Team changes go through normal Git
  review; host overrides go in **Local**.
- The server checks the local draft as you type and lists each problem with its line: YAML that
  does not parse, another `version`, a rule field that is not valid, the reserved `brief` id
  and every rule that shares an id in `context.local.yaml`. Save stays off until no problem is left,
  and the draft stays. Broken shared YAML does not block fixing or saving local rules.
- The **Combined preview** renders shared `context.yaml` on disk and the unsaved local
  draft together for a parent or a worker. It reads `{{file:…}}` paths from the project checkout
  and shows sample values such as `<run.id>` for task variables. Each block shows its layer
  (`shared`, `local`, or `local · overrides shared`), status, size and any skip reason.
  The meter shows the bytes used against the 65,536-byte limit.
- A save is refused when `context.local.yaml` changed on disk after you opened it. You can show the
  disk version, or overwrite it. Your draft stays either way.
- A file that is not valid UTF-8, too large, or not a regular file is read only. So is a copy in
  the fallback project directory, and a file reached through a symbolic link, so the editor cannot
  write another file such as `config.json`. Two saves never pass the version check together.
- Squawk does not commit any file. The rules apply from the next session launch.
- A remote cockpit can save `context.local.yaml` without `remote-settings enable`. The file runs no
  host command, and its file includes cannot leave the worktree
  ([ADR 0055](adr/0055-grant-remote-settings-administration-from-the-host.md) gates only settings
  that persist host commands).

The routes are `GET /api/v1/p/:projectId/session-context` (returning `{ local, shared }`),
`PUT …/session-context` (saving `context.local.yaml` over its version and returning `{ local, shared }`)
and `POST …/session-context/preview` (combined preview of shared on disk + local draft).

### Substitutions

| Token | Value |
| --- | --- |
| `{{task}}` | The run's task text |
| `{{run.id}}` | The run id |
| `{{role}}` | `parent` or `worker` |
| `{{workflow.name}}` | The workflow name |
| `{{step.id}}` | The id of the step being launched |
| `{{project.root}}` | The project root |
| `{{worktree.root}}` | The session's working directory |
| `{{file:<path>}}` | The contents of a file, by a path relative to the session's working directory |

Substitution is one pass over the template. Text that a variable or a file inserts stays
literal: a `{{…}}` inside it is not expanded. A `{{file:…}}` path must stay inside the session's
working directory after symlinks resolve; absolute paths, `..` escapes and symlinks that leave
the worktree are refused. A file must be valid UTF-8. There are no commands, conditionals,
loops, globs or remote sources.

Squawk reads the rules and the files again for each launch. The text a launch receives does not
change after the launch starts.

## Limit

The whole prefix, labels and separators included, can be at most 65,536 bytes of UTF-8. The
brief is added first, then the rules in file order. A block that does not fit is left out whole,
never cut, and the later blocks are still tried.

## What the agent sees

```text
<cezar-context id="brief">
Squawk wrote this brief when it started this session. …

## Goal

> Build the settings page
…
</cezar-context>

<cezar-context id="project-vision">
Project vision:
…
</cezar-context>

---

<the opening message>
```

When the opening message starts with a slash command (`/name`), the launch gets no context, so
that the backend still sees the command at the start. On a task that did work before, the system prompt says: "This task did work before
this session. Run `hsq task brief <id>` before you act." A resumed launch gives that line to the
replacement session only. pi sends one system prompt to a resumed and to a replacement session, so
there the line starts with "If this conversation has no earlier messages:".

## Errors and reports

Errors never stop a launch:

- A `context.yaml` or `context.local.yaml` that cannot be read or parsed, or has another `version`,
  skips only that layer’s rules. The other file’s rules still apply.
- An invalid rule, a duplicate `id` within the same file (every rule that has it), the reserved
  `brief` id, or an unsupported `on` value skips that rule.
- A rule with `enabled: false` is skipped (`muted by context.local.yaml` when it mutes a shared
  rule, otherwise `disabled`).
- An unknown or unavailable variable, or a missing, unreadable, non-UTF-8 or outside file, skips
  that rule.
- A block over the limit is skipped.

The other rules still run. Each fresh-session launch writes one lifecycle line to the task log,
which the cockpit and headless `hsq run` both show:

```text
session context: team-note applied (212 B); project-vision skipped (docs/vision.md) — file docs/vision.md: not found
```

The line names each block, its size, the files it read and why it was skipped. It never contains
file contents. `applied` means the block is in the launch's opening message, not that the provider
confirmed it. Resumed launches (`resume: true`) do not append this line, including when a runner
falls back from a missing native session to a fresh replacement session using
`resumeFallbackContextPrefix`.

The brief has its own line, written after the runner has sent an opening that carries it. A
replacement session writes it too, and a successful native resume does not:

```text
session context: brief applied (6120 B)
session context: brief pointer (slash command)
```

## Native resume

A runner that resumes its own native session keeps that session's history, so Squawk does not
re-inject `<cezar-context>` blocks on native resume (hearsay-tools/squawk#4690). Context injected at
the initial fresh launch stays in the history, and native compaction can summarize or drop it.
Squawk passes the rendered prefix as `AgentRunSpec.resumeFallbackContextPrefix`: if a runner cannot
reopen the stored native session and opens a fresh replacement session instead, the replacement
session still receives the `brief` and `context.yaml` blocks. After a Squawk server restart,
`resumeNotice` tells the agent that the process restarted. Claude keeps the system prompt of a
session's first launch when it resumes (see `SystemPromptOnResume` in
`packages/cezar/src/core/agent-runner.ts`), so a session that started before the notes folder can still
name the handoff file. The notice about the retired file tells it where the copy is.
