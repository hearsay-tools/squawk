# Retire the handoff journal
Status: done

## Goal

Delete the per-task handoff journal (`runs/<id>.handoff.md`, spec 007) and everything that
writes, injects or reads it. Give agents one optional folder that outlives the session
(`HSQ_TASK_DIR`), and tell them about Squawk autosave commits with a Squawk notice, not a file.

Why: an audit of the last 100 runs in this project and 100 in Squeal (2026-12-21, checked again
on 237 runs by two independent reviewers) found:

- The `handoff` context block was injected 200 times, every time on the first launch, when the file
  held only the seed. The seed repeats the prompt: `## Goal` is 97.3% of handoff bytes in this
  project (3.1 MB in 100 runs, 2.9 MB of it from review workers' 45 KB context file).
- All 128 continuations resumed the native session, so the block never carried a Progress log,
  Resume notes or Squawk records.
- Agents spent an estimated 3.0–4.9% of their tool calls on the journal (calls that name the file);
  review workers spent none. Of the 19 multi-session runs in this project's cohort, about half never
  read it again. One long-lived root (`@1825` in Squeal) used it as memory and grew it to 180 KB by
  appending, past the 64 KiB injection cap.
- The operator never opens the cockpit Notes panel. No run called `task_status includeHandoff`,
  `GET /runs/:id/handoff` or `POST /runs/:id/pr` in the window.
- The one case the journal exists for, a fresh session after a runner switch, happened on the
  audit task itself (`d08a932a`, antigravity → Claude). The injected file was the 664 B seed: the
  first agent wrote nothing. Recovery came from reading the run's NDJSON.

What replaces each job:

| Job the journal did | Replacement |
| --- | --- |
| Context for a fresh session (runner switch, later workflow step, lost native session) | The fresh-session brief that Squawk builds: [Task brief](2026-12-22-task-brief.md). Ships first. |
| Agent scratch notes that outlive the session and worktree | `HSQ_TASK_DIR` (§2). Optional, no template, never injected. |
| Autosave notice ("fold this commit back") | A Squawk notice, derived from Git (§3). |
| Operator summary | The task report: [Task brief](2026-12-22-task-brief.md). |
| Cross-task baton (6 of 200 runs read another task's handoff) | An explicit transfer: a message, a published artifact, or context the operator gives the new task. A parent reads its workers' briefs. Access does not widen. |
| Draft PR body (`POST /runs/:id/pr`) | `run.task` and the branch's commit subjects. |

## Out of scope

- The task brief and the task report. They are in [Task brief](2026-12-22-task-brief.md); this
  spec's removal starts after the brief ships.
- Session context rules (`context.yaml`, `docs/context-injection.md`). Only the built-in `handoff`
  block goes.
- Everything else named "handoff": the webhooks notify hand-off (ADR 0075/0085), "hand to agent" in
  the GitHub view, `HostDraftHandoff`, `capabilities.localHandoff`, the terminal hand-off (ADR 0031),
  the `handoffCard`/`handoffWait` guidance strings, and the lint rule
  `agent-session-send-outside-handoff`.
- Autosave itself (spec 006). Only how its report reaches the agent changes.
- Where the campaign skill keeps `state.json`. It stays in the worktree; only the "update the task
  handoff" lines go.
- Specs with `Status: done`. They are design records and are not edited.

## Done when

- **Outcome:** A new task's opening message has no `handoff` block, its system prompt has no journal
  section, its environment has `HSQ_TASK_DIR` and no `HSQ_HANDOFF_FILE`, and no `<id>.handoff.md` is
  created. No resume, retry or restart prompt names a handoff file. After an autosave commit, the
  task that owns the worktree gets one Squawk notice with the commit, and the fold command only while
  that commit is HEAD.
- **Proof:** unit tests for the launch (system prompt, opening message, env), the three retry prompts,
  `resumeNotice`, both restart-text comparisons with old and new text, the autosave notice cases (§3),
  the upgrade copy (§5), and the settings preview. `rg -n "HANDOFF_FILE|handoff\.md|handoffInjected"
  packages scripts .ai/scripts docs` returns only the saved-data readers listed in §5.
- **Failure:** A saved run from before the change still opens, continues and is deleted: its
  `<id>.handoff.md` is never shown, and run retention still deletes it. A saved `continuationMessage`
  that holds the old restart text is still recognized as the restart prompt, and the same text typed
  by a person stays verbatim. A `context.yaml` rule that uses `{{handoff.path}}` is skipped with the
  unknown-variable error.

## Evidence

- Audit and verification: task `@7346` (`d08a932a`), steps 1–3, 2026-12-21. Workers `@7346.1`
  (Claude Opus) and `@7346.2` (Codex GPT 6.3 Astra). Spec review by the same two, 2026-12-22.
- Second review, 2026-12-22: notice channel, upgrade copy recovery, campaign rows, baton access.
- Operator decisions, 2026-12-21/22: remove the journal; keep old files on disk, hidden; add an
  optional task folder.

## 1. What goes

| Area | Removed |
| --- | --- |
| Core | `seedHandoffFile` and its callers (`step-loop.ts:87`, `session-runtime.ts:697`), `renderHandoffRecords`, `writeHandoffRecords`, `refreshHandoffRecords` (and its call at `launch-context.ts:193`), `readHandoff`, `deleteHandoff`, `recordHandoffAutosave`, `recordHandoffPeriodicAutosave` (`handoff.ts`). The journal section and its step strings (`handoff.ts:197–207`). `handoffInstructions` keeps the lifecycle, time zone, reference marker, messaging and attachment text and is renamed `sessionInstructions`. |
| Session context | `HANDOFF_CONTEXT_ID` and its reservation (`id: brief` stays reserved), the `handoff.path` variable, the handoff block in `buildSessionContext`, `handoffInjected` in `launchOpening`, `launchSystemTail` and `workflows/run/types.ts`, the sample handoff in the settings preview. |
| Env | `productEnvEntries('HANDOFF_FILE', …)` (`launch-context.ts:84`), and the scripts that clear it (`scripts/test-git-env.mjs`, `packages/web/e2e/tab-fixture.ts`, `.ai/scripts/mock-wire-evidence.ts`, `.ai/scripts/probe-approvals.ts`). |
| Prompts | "Read the handoff file (HSQ_HANDOFF_FILE)…" in `AUTO_RESUME_PROMPT`, `PROVIDER_RETRY_PROMPT`, `freshRetryPrompt` (`auto-resume.ts:43–51`), `RESTART_CONTINUATION_PROMPT` (`constants.ts:55`), `resumeNotice` (`prompts.ts:51`), and "or in this run's handoff file" (`workflows/types.ts:88`). A resumed native session needs no pointer; a fresh one has the brief in its opening message. The doc comment of `agentDirectories` (`prompts.ts:33–43`) stops naming the file; the grant of the `runs/` folder stays (artifacts and `HSQ_TASK_DIR` live there). |
| Tools and routes | `includeHandoff`, `maxChars` (it only cut the handoff text), `handoff`, `handoffTruncated`, `handoffUrl` in `task_status` and `hsq task status`; `DEFAULT_HANDOFF_MAX_CHARS`; `GET /runs/:id/handoff`; the Goal and Progress log reader in `draft-pr.ts`. |
| Cockpit | The **Notes / handoff** menu item and `NotesPanel` (`run-header.tsx`, `run-header.css`, `run-actions.ts`), `useRunHandoff`, `getRunHandoff`, the query key, and the **Handoff block** card in Settings → Session context. |
| Project migration | Planning a `handoff` rewrite for new migrations (`plan.ts:208–243`). Applying one stays (§5). |
| Store | The immediate-commit branch for `handoffRecords` patches (`runs/store.ts:852–858`). |
| Lint | `handoff-write-outside-writers` and `handoff-written-outside-handoff-module` (`owner-policies.ts`, `owner-process-rules.ts`, `.oxlintrc.json:53–54`, `packages/cezar/src/lint/layers.json`). |
| Contract | `exactLineIndex`/`nextLineIndex` move to the module of their last caller. The plugin subpath `./plugin/contract/handoff` (`packages/cezar/package.json:52`, `plugin/contract-modules.ts:11`) and the api-client re-export `packages/api-client/src/contract/handoff.ts` go (breaking). `handoffRecordsSchema` stays for decoding saved rows (§5). |
| Test mocks | `writeHandoff` in `scripts/mock-claude.mjs` (`productEnv('HANDOFF_FILE')`); the `<cezar-context id="handoff">` fixture in `scripts/readme-screenshots.test.mjs`. |

## 2. `HSQ_TASK_DIR`

- Path: `<dataDir>/runs/<id>-notes/`, beside `<id>-artifacts/`, outside the worktree.
- Owner: the task whose id names it. A worker, including a shared-workspace worker, gets its own.
- Created at every launch when missing, so runs from before the upgrade get one at their next launch.
  When the data dir is read-only or the create fails, Squawk leaves `HSQ_TASK_DIR` unset and the
  session starts as usual; no error reaches the agent.
- The system prompt adds one sentence, only when the variable is set: "`HSQ_TASK_DIR` is a folder
  that outlives this session and its worktree. Keep files there that a later session would need;
  Squawk lists them in this task's brief." No template, no required file, no duties.
- Squawk never injects its files. The task brief lists names, sizes and modification times.
- An inherited `HSQ_TASK_DIR` never reaches a session (`core/agent-env.ts`): a task that another
  task's process started, and that got no folder of its own, must not write to its parent's.
- Run retention deletes it with the run, from the run's own data dir (`sourceDataDir`,
  `run-retention.ts:297–300`), as it does `<id>-artifacts/`. Project migration moves it with the
  whole data folder; it needs no journal entry (artifacts get only a metadata rewrite,
  `plan.ts:216`).

## 3. Autosave notice

Today an autosave writes `RunRecord.handoffRecords`, rewrites the file's records block and, except
for periodic saves, posts a cockpit note. The agent sees the block only when it reads the file
(2 of 6 autosave runs in Squeal did; 4 found the commit with `git log`).

After this change:

- **Who:** every run that owns its branch: a root with `workspace.kind` `owned`, an isolated worker
  with `owned-isolated` (`contract/src/delegation.ts:40–48`), and a task from before workspaces with
  no `workspace` field but its own worktree and branch (`run-workspace.ts:250–254`). A
  shared-workspace worker gets no notice: the commits belong to its parent.
- **What:** Squawk lists commits on the run's branch since its base whose subject starts with
  `cezar autosave (` (`autosave-commit.ts:320`): `<workspace.baselineSha>..<workspace.branch>`, or for
  a task without `workspace`, `<baseBranch>..<branch>`. It reads the branch ref, not the worktree, so a
  removed worktree still works; an unborn or missing branch lists nothing.
- **When:** at each launch, and with each later input Squawk delivers anyway (a message, a wait
  result, a Continue) when the newest autosave SHA differs from `run.autosaveNoticeSha`. It never
  starts a turn or wakes a parked task by itself. Squawk stores the SHA after the runner accepted the
  input. A crash in between sends the same notice once more, which is harmless. For a live session
  it reads Git again only after this process made another autosave commit.
- **How:** always after the input's own text, never before it: a separate paragraph that starts
  with `SUPERVISOR_NOTICE_PREFIX` (`supervisor-notices.ts:16`), at launch after the opening text and
  later after that input's text. A message that starts with a native `/command`
  keeps it at character zero. A skill that Squawk sends as a native trigger carries the notice at the
  end of its arguments. Every bundled runner delivers text after a slash command, so no opening has
  to hold its notice back. A nudge from Squawk itself carries no notice: it is not an input.
- **Text:** "Squawk made N autosave commit(s) on your branch, newest `<sha>`." When the worktree
  exists, has the task branch checked out, and HEAD equals that SHA, it adds: "To fold it into your
  next commit, run `git reset --soft <sha>~1`." Otherwise no command: a reset would also drop later
  commits.
- **Cockpit notes:** commit and skip notes stay. The periodic timer, which posts none today, posts
  one note for the first periodic commit of each process run; a restart may post one more.
- `handoffRecords` is no longer written. A skip report ("work left uncommitted") needs no notice:
  the work is in `git status`.

## 4. Docs and skills

Edit, in the same change: `docs/context-injection.md` (the handoff sections and the `{{handoff.path}}`
row), `docs/configuration.md`, `.env.example`, `README.md:30`, `docs/migration.md`, ADR 0021 and
ADR 0056 (a superseded note for the records part), and the campaign skill (rows below).
`CODE_REVIEW.md:92` uses `*.handoff.md` as an example in the reader-search rule; replace the example
with `*.ndjson`. Run `node scripts/readers.mjs 'HSQ_HANDOFF_FILE' 'HSQ_TASK_DIR'` and
`node scripts/readers.mjs 'handoff file' ''` for the rest.

## 5. Saved data and live runs

| Saved data | After the change |
| --- | --- |
| `runs/<id>.handoff.md` in `.ai/squawk/` and legacy `.ai/cezar/` | Never shown. At the first launch after the upgrade, a file that holds anything beyond its seed is copied to `<id>-notes/handoff.md`. "Beyond its seed" means any line other than the seeded header, the `## Goal` section, the empty `## Progress log` and `## Resume notes` headings, and Squawk's records block, so notes under an agent's own headings are kept too. Only a regular file is read: a FIFO would block the launch, and a link can name any file. Squawk writes the copy to a temporary name in that folder, then rename, so an interrupted copy leaves no partial file and the next launch copies again. No copy when the target exists, the notes folder could not be created, or the read fails; then no notice names it. Run retention still deletes the original (`run-retention.ts:172–176, 297–300`). |
| The upgrade notice | Sent once per run, in the opening of the launch that made or found the copy, only when the copy exists. `run.handoffRetiredNoticeAt` records it after the runner accepted the input; a crash in between sends it once more. |
| A process started before the upgrade (old env) | Its `HSQ_HANDOFF_FILE` path still exists on disk. The moved-task check in `task-files/artifact-cli.ts:77` keeps checking `<id>.handoff.md` beside the new `<id>-notes/`. |
| `RunRecord.handoffRecords` | Decoded by `handoffRecordsSchema` (`contract/src/runs.ts:27,479`, `run-decode.ts:88–89`) and ignored. Not written. |
| `continuationMessage.text` equal to the old `RESTART_CONTINUATION_PROMPT` | `run-control.ts:365` and `continuation-admission.ts:176–178` accept the old and the new text. Each keeps its other conditions: `origin: 'lifecycle'` on a recovered message, or, without one, a deferred Continue with no conversation and no answer input. Text a person typed stays verbatim. |
| Project migration journal entries with `kind: 'handoff'` | The schema still parses them. Recovery (`steps.ts:266–274`) today requires a regular file; it changes to skip the entry when the file is missing, and to apply it otherwise. |
| User `context.yaml` rules with `{{handoff.path}}` or `id: handoff` | `{{handoff.path}}` is an unknown variable: the rule is skipped with that error. `id: handoff` becomes a valid id. |

## Crash consistency

| Transition | Persisted writes in order | Interruption | State left on disk | Recovery trigger and step | Recovered state |
| --- | --- | --- | --- | --- | --- |
| Upgrade copy | 1. temp file in `<id>-notes/` 2. rename to `handoff.md` | Before 1 | No copy | The next launch copies | Copy exists |
| | | After 1, before 2 | A temp file, no `handoff.md` | The next launch removes stale temp files of this name and copies again | Copy exists |
| | | After 2 | Copy exists | None | Copy exists |
| Upgrade notice | 1. input with the notice accepted by the runner 2. `run.handoffRetiredNoticeAt` | Before 1 | No notice, no flag | The next launch carries it | Notice sent once, flag set |
| | | After 1, before 2 | Notice sent, no flag | The next launch carries it again | Sent once more per such crash, flag set |
| Autosave notice | 1. input with the notice accepted 2. `run.autosaveNoticeSha` | Before 1 | Old SHA | The next launch or input carries it | Notice sent, SHA set |
| | | After 1, before 2 | Notice sent, old SHA | The next launch or input carries it again | Sent once more per such crash, SHA set |
| Repeated recovery | Same | A crash during each retry | As above | Each launch or input repeats the same check | Converges: each step is idempotent or harmless when repeated |
| No live session | — | — | — | The copy and both flags are read at the next launch or input; nothing runs without a session | As above |

## Removed rule text

| Paragraph | Disposition |
| --- | --- |
| System prompt "## Handoff (Squawk)" intro line (`handoff.ts:204`) | Dropped because: no run used the injected file. |
| Step 1, read variant (`handoff.ts:198`) | Moved to: the fresh-session brief ([Task brief](2026-12-22-task-brief.md) §5). |
| Step 1, injected variant (`handoff.ts:200`) | Moved to: the fresh-session brief. |
| Step 2, Progress log line (`handoff.ts:206`) | Moved to: the task report instruction ([Task brief](2026-12-22-task-brief.md) §2). |
| Step 3, Resume notes (`handoff.ts:207`) | Moved to: the task report instruction. |
| Squawk records note (`handoff.ts:197`) | Moved to: the autosave notice (§3). |
| "Read the handoff file…" in `AUTO_RESUME_PROMPT` (`auto-resume.ts:43`) | Moved to: the fresh-session brief; a native resume keeps its own context. |
| Same, in `PROVIDER_RETRY_PROMPT` (`auto-resume.ts:46`) | Moved to: the fresh-session brief. |
| Same, in `freshRetryPrompt` (`auto-resume.ts:50`) | Dropped because: the retry is the first session; the step prompt follows. |
| Same, in `RESTART_CONTINUATION_PROMPT` (`constants.ts:55`) | Moved to: the fresh-session brief. |
| Same, in `resumeNotice` (`prompts.ts:51`) | Moved to: the fresh-session brief. |
| `docs/context-injection.md` "The handoff block" | Dropped because: the block no longer exists. |
| `docs/context-injection.md` "Native resume" paragraph on `refreshHandoffRecords` (lines 214–217) | Dropped because: no records are rendered into a file. |
| `docs/context-injection.md` "Native resume" paragraph on `resumeNotice` (lines 218–221) | Moved to: the task brief docs. |
| `campaign/SKILL.md:46` "…and link it from the handoff" | Moved to: the task report (`evidence` links `state.json`). |
| `campaign/SKILL.md:248` "Update the handoff and call `squawk_done`" | Moved to: the task report instruction (`squawk_report` before finishing). |
| `cleanup-worker-brief.md:115` "Record each round's mechanism and case in your handoff" | Moved to: the task report's `decisions`; the parent reads the worker's brief for a replacement worker. |
| `cleanup-worker-brief.md:169` "…keep your handoff current" | Moved to: the task report instruction. |
| `feature-delivery.md:128` "…mechanism and case in your handoff" | Moved to: the task report's `decisions`. |
| `feature-delivery.md:177` "…keep the handoff current" | Moved to: the task report instruction. |
| `feature-delivery.md:208` "The state-model and handoff rules below still apply" | Moved to: "The state-model and report rules below still apply". |
| `feature-delivery.md:228` "…new case in its handoff, so a replacement worker keeps…" | Moved to: the task report's `decisions`; the parent passes the old worker's brief to the replacement. |
| `state.md:53` "Read the ledger and handoff" | Moved to: "Read the ledger and the task brief" (`hsq task brief`, or the opening brief of a fresh session). |
| `epic-mode.md:131` "Previous handoff/state: <paths>" | Moved to: "Previous brief/state: <task id, state.json path>". |
| Lint rule `handoff-write-outside-writers` | Dropped because: no writer is left. |
| Lint rule `handoff-written-outside-handoff-module` | Dropped because: no writer is left. |

## Resume cases

| Case | What resumes it: step, session, runner | What the agent gets |
| --- | --- | --- |
| Queued continuation across a restart | Same step; native resume of the step's session on its runner (Claude, Codex: resume or fail; antigravity, opencode, pi, omp: may fall back to a fresh session) | `resumeNotice` says the process restarted. A fresh fallback session gets the brief. |
| Continuation with no session | A root Continue without a session is refused (`continuation-admission.ts:112`); a workflow step without a session starts fresh | Fresh: the brief. |
| Mixed-runner workflow step | Next step, new session on that step's runner | Fresh: the brief, with the earlier step's report. |
| Multi-step workflow resumed mid-way | The held step's session, native resume on that step's runner | A fresh fallback gets the brief; the step prompt names earlier steps' reports (`workflows/types.ts:88`). |
| Human Continue racing the automatic one | The first accepted Continue launches on the step's session; the other is refused as today | The launching input gets the new prompt text, and the brief only when its session is fresh. |
| Provider retry before the first session | Same step, new session | `freshRetryPrompt` with the step prompt; no brief (first session). |
| Session that started before the upgrade, resumed after it | Native resume of its session on its runner | Its old system prompt names `HSQ_HANDOFF_FILE`, now unset. When the copy exists, the input carries the upgrade notice: "The handoff file is retired. Your earlier notes are in `$HSQ_TASK_DIR/handoff.md`." Otherwise no notice. |

## Plan

One PR, after the task brief ships. Breaking (`!`): `HSQ_HANDOFF_FILE`, `{{handoff.path}}`,
`GET /runs/:id/handoff`, `includeHandoff`, the plugin contract export and the api-client export.
Order inside the PR: prompts, env and the notes folder; session context; autosave notice; tools and
routes; cockpit; migration, store and lint; docs and skills.
