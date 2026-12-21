# Retire the handoff journal
Status: draft

## Goal

Delete the per-task handoff journal (`runs/<id>.handoff.md`, spec 007) and everything that
writes, injects or reads it. Give agents one optional folder that outlives the session
(`HSQ_TASK_DIR`), and tell them about Squawk autosave commits from Git, not from a file.

Why: an audit of the last 100 runs in this project and 100 in Squeal (2026-12-21, checked again
on 237 runs by two independent reviewers) found:

- The `handoff` context block was injected 200 times, every time on the first launch, when the file
  held only the seed. The seed repeats the prompt: `## Goal` is 97.3% of handoff bytes in this
  project (3.1 MB in 100 runs, 2.9 MB of it from review workers' 45 KB context file).
- All 128 continuations resumed the native session, so the block never carried a Progress log,
  Resume notes or Squawk records.
- Agents spent 3.0–4.9% of their tool calls on the journal; review workers spent none. 13 of 17
  multi-session runs here never read it. One long-lived root (`@1825` in Squeal) used it as memory
  and grew it to 180 KB by appending, past the 64 KiB injection cap.
- The operator never opens the cockpit Notes panel. No run called `task_status includeHandoff`,
  `GET /runs/:id/handoff` or `POST /runs/:id/pr` in the window.
- The one case the journal exists for, a fresh session after a runner switch, happened on the
  audit task itself (`d08a932a`, antigravity → Claude). The injected file was the 664 B seed: the
  first agent wrote nothing. Recovery came from reading the run's NDJSON.

What replaces each job:

| Job the journal did | Replacement |
| --- | --- |
| Context for a fresh session (runner or account switch, lost native session, restart) | The fresh-session brief that Squawk builds from the run record, Git and the event log: [task brief spec](2026-12-22-task-brief.md). Lands first. |
| Agent scratch notes that outlive the session and worktree | `HSQ_TASK_DIR` (this spec, §2). Optional, no template, never injected. |
| Autosave notice ("fold this commit back") | One line in the next agent input, derived from Git (this spec, §3). |
| Operator summary | The task report: [task brief spec](2026-12-22-task-brief.md). |
| Cross-task baton (6 of 200 runs read another task's handoff) | `hsq task brief <id>`, which lists the other task's `HSQ_TASK_DIR` files. |
| Draft PR body (`POST /runs/:id/pr`) | `run.task` and the branch's commit subjects. |

## Out of scope

- The fresh-session brief and the task report. They are in the [task brief spec](2026-12-22-task-brief.md),
  and this spec's removal step starts only after the brief ships.
- Session context rules (`context.yaml`, `docs/context-injection.md`). They stay; only the built-in `handoff` block goes.
- Everything else named "handoff": the webhooks notify hand-off (ADR 0075/0085), "hand to agent" in
  the GitHub view, `HostDraftHandoff`, `capabilities.localHandoff`, the terminal hand-off (ADR 0031),
  and the `handoffCard`/`handoffWait` guidance strings.
- Autosave itself (spec 006). Only how its report reaches the agent changes.

## Done when

- **Outcome:** A new task's opening message has no `handoff` block, its system prompt has no journal
  section, its environment has `HSQ_TASK_DIR` and no `HSQ_HANDOFF_FILE`, and no file named
  `<id>.handoff.md` is created. A resume, retry or restart prompt never names a handoff file. After an
  autosave commit, the agent's next input names the commit and the fold command.
- **Proof:** unit tests for the launch (system prompt, opening message, env), for the three retry
  prompts and `resumeNotice`, for the Git-derived autosave line, and for the settings preview. In review,
  `rg -n "HSQ_HANDOFF_FILE|handoff\.md|handoffInjected" packages scripts .ai docs`
  returns only the saved-data readers this spec keeps (§5).
- **Failure:** A saved run from before the change still opens, continues and is deleted: its
  `<id>.handoff.md` stays on disk, is never shown, and run retention still deletes it. A saved
  `continuationMessage` holding the old restart prompt text is still recognized as the restart
  prompt. A `context.yaml` rule that uses `{{handoff.path}}` is skipped with the unknown-variable
  error, as for any unknown variable.

## 1. What goes

| Area | Removed |
| --- | --- |
| Core | `seedHandoffFile`, `handoffPath` callers in `step-loop.ts` and `session-runtime.ts`, `renderHandoffRecords`, `writeHandoffRecords`, `refreshHandoffRecords`, `readHandoff`, `deleteHandoff` (`handoff.ts`). The journal section and its three step strings (`handoff.ts:197–207`). `handoffInstructions` keeps the lifecycle, time zone, reference marker, messaging and attachment text and is renamed `sessionInstructions`. |
| Session context | `HANDOFF_CONTEXT_ID` and its reservation, the `handoff.path` variable, the handoff block in `buildSessionContext`, `handoffInjected` in `launchOpening`, `launchSystemTail` and `workflows/run/types.ts`, the sample handoff in the settings preview. |
| Env | `HSQ_HANDOFF_FILE` in `launch-context.ts`, and the scripts that clear it (`scripts/test-git-env.mjs`, `packages/web/e2e/tab-fixture.ts`, `.ai/scripts/mock-wire-evidence.ts`, `.ai/scripts/probe-approvals.ts`). |
| Prompts | "Read the handoff file (HSQ_HANDOFF_FILE)…" in `AUTO_RESUME_PROMPT`, `PROVIDER_RETRY_PROMPT`, `freshRetryPrompt` (`auto-resume.ts`), `RESTART_CONTINUATION_PROMPT` (`constants.ts`), `resumeNotice` (`prompts.ts`), and "or in this run's handoff file" (`workflows/types.ts:88`). Each says instead that a fresh session's opening message carries the task brief; a resumed session needs no pointer. |
| Tools and routes | `includeHandoff`, `handoff`, `handoffTruncated`, `handoffUrl` in `task_status` and `hsq task status`; `DEFAULT_HANDOFF_MAX_CHARS`; `GET /runs/:id/handoff`; the Goal/Progress log reader in `draft-pr.ts`. |
| Cockpit | The **Notes / handoff** menu item and `NotesPanel` (`run-header.tsx`, `run-header.css`, `run-actions.ts`), `useRunHandoff`, `useTaskPreviewHandoff`, `getRunHandoff`, the query key, the Progress log lines in the task preview (`task-status-groups.tsx`, `lib/task-preview.ts`), and the **Handoff block** card in Settings → Session context. |
| Project migration | The `handoff` Worktree-line rewrite in `plan.ts` and `steps.ts`. |
| Lint | `handoff-write-outside-writers` and `handoff-written-outside-handoff-module` (`owner-policies.ts`, `owner-process-rules.ts`, `.oxlintrc.json`, `layers.json`). `agent-session-send-outside-handoff` stays; it is about input delivery. |
| Contract | `exactLineIndex`/`nextLineIndex` move out of `contract/src/handoff.ts` if a caller is left, else go. The `./plugin/contract/handoff` export goes (breaking, `!`). |
| Test mocks | `writeHandoff` in `scripts/mock-claude.mjs`; the Goal check in `mock-session-context.mjs`; the `<cezar-context id="handoff">` fixture in `scripts/readme-screenshots.test.mjs`. |

## 2. `HSQ_TASK_DIR`

- Path: `<dataDir>/runs/<id>-notes/`, beside the `<id>-artifacts/` folder, outside the worktree. Each
  worker gets its own. Squawk creates it at the first launch, empty, and sets `HSQ_TASK_DIR` in
  every session of the task.
- The system prompt adds one sentence: "`HSQ_TASK_DIR` is a folder that outlives this session and
  its worktree. Keep files there that a later session or task would need; Squawk lists them in
  this task's brief." No template, no required file, no duties.
- Squawk never injects its files. The task brief lists their names, sizes and modification times, so
  a fresh session or a successor task can read them on purpose.
- Run retention deletes the folder with the run. Project migration moves it like `<id>-artifacts/`.
- The moved-task check in `artifact-cli.ts:76` used the seeded handoff file as its second signal.
  It uses `HSQ_TASK_DIR` instead, which is also created at every task start.

## 3. Autosave notice from Git

Today an autosave writes `RunRecord.handoffRecords` and rewrites the file's records block. The
agent reads that block only when it reads the file (2 of 6 autosave runs in Squeal did; 4 found
the commit with `git log`).

After this change:

- At each launch and each turn that delivers input (a Continue, a wait result, a message), Squawk
  lists the commits on the task branch since its base whose subject starts with `cezar autosave (`.
  When the list is not empty, the input starts with one line: "Squawk autosave commits on your
  branch: N, latest <sha>. To fold the latest into your own commit while it is HEAD, run
  `git reset --soft <sha>~1`." A folded commit is no longer on the branch, so the line goes away by
  itself. No cursor is stored, so there is no crash state.
- The cockpit notes that autosave already posts stay. The periodic timer posts none today; it posts
  one note per run of consecutive periodic commits, as the merged record does now.
- Squawk stops writing `handoffRecords`. The run decoder keeps accepting the field on saved rows and
  ignores it.
- A skip report ("work left uncommitted") needs no line: the work is in `git status`.

## 4. Docs, skills and specs

Edit, in the same change: `docs/context-injection.md` (the handoff sections and the `{{handoff.path}}`
row), `docs/configuration.md`, `.env.example`, `README.md`, `CODE_REVIEW.md:92`, `docs/migration.md`,
ADR 0021 and ADR 0056 (add a superseded note for the records part), the active specs
`2026-10-17-unified-waits.md`, `2026-12-03-task-actors.md` and `2026-12-17-component-places.md`, and
the campaign skill (`SKILL.md`, `references/cleanup-worker-brief.md`, `feature-delivery.md`,
`state.md`, `epic-mode.md`). Run `node scripts/readers.mjs 'HSQ_HANDOFF_FILE' 'HSQ_TASK_DIR'` and
`node scripts/readers.mjs 'handoff file' ''` for the rest.

## 5. Saved data that upgrades must still handle

| Saved data | After the change |
| --- | --- |
| `runs/<id>.handoff.md` in `.ai/squawk/` and legacy `.ai/cezar/` | Stays on disk, never read or shown. Run retention still deletes it (`run-retention.ts:172–176, 297–300`). |
| `RunRecord.handoffRecords` | Decoded and ignored. Not written. |
| `continuationMessage.text` equal to the old `RESTART_CONTINUATION_PROMPT` | `run-control.ts:365` compares against the old string and the new one, so an upgraded run in a restart is still recognized. |
| Project migration journal entries with `kind: 'handoff'` | The schema still parses them; crash recovery applies the rewrite when the file exists and skips it otherwise. |
| User `context.yaml` rules with `{{handoff.path}}` or `id: handoff` | `{{handoff.path}}` is an unknown variable: the rule is skipped with that error. `id: handoff` becomes a valid id. |

## Removed rule text

| Paragraph | Disposition |
| --- | --- |
| System prompt "## Handoff (Squawk)" steps 1–3 and the Squawk records note (`handoff.ts:197–207`) | Dropped because: no run used the injected file; the brief replaces recovery (task brief spec). |
| "Read the handoff file (HSQ_HANDOFF_FILE) to recover context" in the retry, restart and resume prompts | Moved to: the task brief spec's fresh-session rule. |
| `docs/context-injection.md` "The handoff block" and the restart paragraphs | Dropped because: the block no longer exists; rules sections stay. |
| Campaign skill "keep/update the task handoff" lines (`SKILL.md:46,248`, `cleanup-worker-brief.md:115,169`, `feature-delivery.md:128,177,228`, `state.md:53`, `epic-mode.md:131`) | Moved to: `HSQ_TASK_DIR` for the campaign state file; the progress duty to the task report. |
| Lint rules `handoff-write-outside-writers`, `handoff-written-outside-handoff-module` | Dropped because: no writer is left. |
| `CODE_REVIEW.md:92` handoff check | Dropped because: no handoff file is left to check. |

## Resume cases

| Case | What the agent gets after this change |
| --- | --- |
| Queued continuation across a restart | `resumeNotice` says the process restarted. A resumed native session needs nothing else; a fresh one gets the brief. |
| Continuation with no session | A fresh session: its opening message carries the brief. |
| Mixed-runner workflow step | The next step opens a fresh session on another runner: the brief, as above. |
| Multi-step workflow resumed mid-way | The step prompt names earlier steps' reports (`workflows/types.ts:88` without "handoff file"). |
| Human Continue racing the automatic one | Unchanged; only the prompt text changes. |
| Provider retry before the first session | `freshRetryPrompt` carries the step prompt; no handoff pointer. |

## Plan

One PR, after the task brief ships. Order inside it: prompts and env, session context, tools and
routes, cockpit, migration and lint, docs and skills. Breaking (`!`): `HSQ_HANDOFF_FILE`,
`{{handoff.path}}`, `GET /runs/:id/handoff`, `includeHandoff`, the plugin contract export.

## Evidence

- Audit and verification: task `@7346` (`d08a932a`), steps 1–3, 2026-12-21. Workers `@7346.1`
  (Claude Opus) and `@7346.2` (Codex GPT 6.3 Astra).
- Surface map: read-only sweep at `836593e6d`, listed in §1, §4 and §5.
