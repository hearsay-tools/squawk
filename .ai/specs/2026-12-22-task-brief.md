# Task brief
Status: done

## Goal

One record tells anyone who returns to a task where it stands: the operator after a few hours, a
fresh agent session after a runner switch, and a parent checking its workers. It has two parts:

- **A report** that the agent writes in fixed short sections with a new `squawk_report` tool at
  milestones: a headline, where it stands, done, next, decisions with reasons, risks, evidence.
- **Facts** that Squawk reads itself when someone asks: pull requests and their checks, workers,
  open cards and waits, branch and commits, artifacts, `HSQ_TASK_DIR` files, time and tokens.

Squawk shows the report on top of the task's **Overview** tab, its headline on the rows of the
Working and Finished pages, headline and state in `hsq message tasks`, the brief as text from
`hsq task brief <id>`, and the brief in the opening message of a fresh session.

Why: the operator returns to a task and must either ask for a progress update or read the
transcript. The handoff journal was meant to carry this and did not
([Retire the handoff journal](2026-12-22-retire-the-handoff-journal.md)). The one fresh session in
the audit (task `d08a932a`, a Continue that moved from antigravity to Claude) recovered its context
by reading a 3.8 MB NDJSON file.

## Out of scope

- Removing the handoff journal: [Retire the handoff journal](2026-12-22-retire-the-handoff-journal.md),
  which ships after this spec. Until then `HSQ_TASK_DIR` may not exist; the brief treats a missing
  folder as empty.
- Card views, card attachments and the pull request decision brief:
  [Decision cards](2026-12-22-decision-cards.md). Report `evidence` takes links until attachment refs exist.
- Squawk rotating sessions to save context. Native compaction works: one root ran 23 hours through
  37 compactions.
- A summary written by a model at read time. The operator chose agent-written fields.
- A progress card. An open card marks the task "needs you" and notifies.
- A report field on `squawk_wait`, `squawk_ask` or `squawk_done`. Their strict schemas, transport
  caps (16 KiB for wait and done, 256 KiB for ask, `built-in-tool-definitions.ts:20–35`) and retry
  hashes (`wait-registration.ts:16–31`) would let a bad report refuse a wait or a finish. The
  operator chose a separate tool.

## Done when

- **Outcome:** After an agent calls `squawk_report`, the task's **Overview** tab shows its sections
  first, "Reported N ago" and what changed since; its row on Working or Finished shows the headline;
  both without a page reload; a peer root task running
  `hsq message tasks` sees the headline, state and update time; `hsq task brief <id>` prints the
  brief as text. A fresh session on a run that had an earlier session opens with the brief, and the
  transcript has `session context: brief applied (<bytes> B)`.
- **Proof:** contract tests for the report schema and limits; unit tests for `squawk_report`
  (accept, refuse, repeat), the text renderer and its budget, discovery fields, the route's
  authority, and the fresh-session opening for each trigger in §5; browser screenshots of Overview
  and a task row at desktop size and 360 × 640, light and dark.
- **Failure:** A report over a limit is refused by `squawk_report` with `invalid_report` and the
  issues; the earlier report stays. A peer task asking for another root's full brief gets
  `403 denied_scope`. A native resume gets no brief.

## Evidence

- Audit: task `@7346` (`d08a932a`), 2026-12-21; verified by `@7346.1` and `@7346.2`.
- Spec review by the same two, 2026-12-22: report on lifecycle calls is unsafe (strict schemas,
  retry hashes); fresh-session paths differ per runner; peer authority must not widen.
- Second review, 2026-12-22: durability of the report write, self and supervisor authority,
  fresh-session rule by prior work, budget reservation, messaging-off targets.
- Operator decisions, 2026-12-22: agent-written structured fields; one spec for the brief and the
  fresh-session opening; a separate `squawk_report` tool; peers see headline, state and update time;
  the full brief goes to the operator, the task itself and a parent for its workers.
- Operator decision on the cockpit, 2026-12-22 (hearsay-tools/squawk#5702): the report goes on top of
  Overview, above the status card. There is no Brief tab and no Publish button. The headline shows on
  the rows of the Working and Finished pages, not in the sidebar.

## 1. The report

```ts
// packages/contract/src/task-report.ts
const oneLine = /^[^\r\n\u2028\u2029]*$/;           // no line breaks
const line = z.string().trim().min(1).max(200).regex(oneLine);
taskReportSchema = z.object({
  headline: z.string().trim().min(1).max(120).regex(oneLine),   // one line: rows, peers
  stage: z.enum(['plan', 'build', 'verify', 'deliver']).optional(),
  state: z.string().trim().max(800).optional(),  // where it stands, a short paragraph
  done: z.array(line).max(8).optional(),
  next: z.array(line).max(8).optional(),
  decisions: z.array(z.object({ what: line, why: line })).max(6).optional(),
  risks: z.array(line).max(5).optional(),
  evidence: z.array(z.object({ label: line, href: z.string().max(512) })).max(8).optional(),
}).strict();   // whole report at most 12 KiB JSON-encoded
```

- Stored on the run as `report: { ...fields, updatedAt, fingerprint }` (fingerprint in §3), one
  store write that commits at once, before the tool answers: `report` joins the patches that
  `runs/store.ts:852–858` commits immediately. Each accepted report
  replaces the earlier one whole. A report without `stage` leaves the last declaration and its
  time intact ([In flight §2](2026-12-28-in-flight-page.md#2-the-stage)). History needs no extra event: the transcript already holds each
  `squawk_report` tool call with its input.
- Inline Markdown (code, links, emphasis) in `state` and lines; no headings, images or HTML. `href`
  takes `http(s)` URLs, cockpit artifact links and project-relative paths; anything else is refused.
- Every task has one, workers included. A parent sees its workers' headlines in its own brief.
- `squawk_done.summary` stays the one-line close note. Overview and the brief show it as
  **Final note** when the task is done.

## 2. `squawk_report`

- A new Squawk tool on every session, beside `squawk_wait`, in every tool-grant case that has the
  other Squawk lifecycle tools (`tool-grant-parity-cells.testkit.ts` gains its cells). Input: the
  report fields. Transport cap 16 KiB.
- Answer: `{ ok: true, updatedAt }`; `{ ok: true, unchanged: true }` when the fields equal the
  stored ones and no newer stage change superseded a repeated declaration; `{ ok: false, code: 'invalid_report', issues }`; or `{ ok: false, code: 'unavailable' }`
  when the store write fails, with the earlier report kept.
- No retry key. The tool answers only after the commit, so a retry after an unknown outcome sends
  the same fields and gets `unchanged` unless it declares a superseded stage again. A report is the agent's latest view; the agent decides what
  it sends, so "newer" is simply the last accepted call.
- It never ends a turn and never changes a wait, card or run state.
- The session instructions get one paragraph: "Call `squawk_report` when the task reaches a
  milestone: plan settled, PR opened, blocker found or cleared, before finishing. Write for a person
  returning after hours: a one-line headline, where it stands, done, next, decisions with their
  reasons, risks. One line per item. Do not repeat what Squawk shows: checks, workers, cards and
  commits are added for you."
- `squawk_done` on a root task that never sent a report answers with a reminder to call
  `squawk_report`; the finish is still accepted.

## 3. Facts

Computed when read, never stored. Each source fails alone and shows "unavailable".

| Fact | Source | Bound |
| --- | --- | --- |
| Goal | `run.task`, the current step's name | First 4 KB, always kept |
| Pull requests: checks, reviews, merge state, unresolved threads | Declared PRs (`HSQ:PR=`) and the forge cache | 5 PRs |
| Workers: code, title, status, report headline | Owned workers | 10, newest first, "+N more" |
| Open cards and waits | Card store, wait store | All (at most 5 cards) |
| Branch, commits ahead of base, diffstat, autosave commits | Git on the branch ref (`workspace.baselineSha..branch`), not the worktree, so a removed worktree still works. A shared-workspace worker shows "works in its parent's branch" | 20 commit subjects |
| Artifacts | Published artifacts of the task | 10, newest first |
| Notes | `HSQ_TASK_DIR` names, sizes, modification times; missing folder = none | 20 files |
| Time and cost | Run start, last activity, tokens | — |
| Staleness | The report stores a fingerprint at write time: branch head SHA, each declared PR's head SHA and state, each owned worker's status. A PR's head SHA is known only when a PR wait of the task observed it; otherwise it is `unknown`. The brief compares the report's values with the current ones and names what changed. A reader treats `unknown` as not comparable, never as changed. | — |

## 4. Where it shows, and who may read it

| Surface | Content | Who |
| --- | --- | --- |
| Task thread **Overview** tab, whole page and side pane | The report above the status card: headline, "Reported N ago", state, what changed since, next, done, decisions, risks, evidence, and **Final note** when done. Overview already shows the live facts below it. A task without a report shows nothing in its place, so the status card comes first. The report is on the run, so it shows when the changes cannot be read; Overview then says so. | Operator |
| `GET /runs/:id/report-changes` | `{ changes, partial? }`: the changes the brief names (§3, Staleness), from the same reader. `partial` says that a fact the report knew could not be read now: the branch, the workers, one worker's record, or a pull request that is not merged, whose read failed or was not made, and of which nothing newer than the report was seen. A deleted worker and a fact the report stored as `unknown` do not count. A missing or deleted task answers `404`, a record that does not decode `409 unavailable`. Overview asks when it opens, after a new report and every 30 s. | Operator. Not in `TASK_ACTOR_ALLOWED_ROUTES`. |
| Rows of the Working and Finished pages, root tasks | The headline under the title. It comes with the row's own data (`reportHeadline` in the run summary and in the activity snapshot), so no row sends a request. A task without a report gets no line. The row's Usage popover shows it in place of the Progress log preview. Not in the sidebar. | Operator |
| `hsq message tasks` | Each entry adds `headline`, `state` and `reportUpdatedAt` when that task has messaging on (`messagingAllowed`, `task-discovery.ts:21`), whatever its status; an entry for a task with messaging off adds nothing. `accepts` is not the gate: it is also false for settled, stopping and finishing tasks (`task-discovery.ts:22`). Changes `toRunSummary` (`contract/src/runs.ts:736`), the discovery schema and its projection (`contract/src/discovery.ts:25–35`, `task-discovery.ts:20–26`). | Unchanged gate: a root caller with messaging on, same project (`task-discovery.ts:13–15`) |
| `GET /runs/:id/brief`, `hsq task brief <id>`, `task_status { includeBrief: true }` | The brief as Markdown | Operator. A task actor (active, `task-actor-policy.ts:192–195`) when the target is itself (a new rule: `mayOperate` refuses self, `runs/task-rights.ts:129–133`) or when `mayOperate` allows it: its direct supervisor or a family-record holder (`task-rights.ts:154–158`). Added to `TASK_ACTOR_ALLOWED_ROUTES`. A worker does not read its parent's. |
| Fresh-session opening | `<cezar-context id="brief">` (§5) | The session's own task |

## 5. Fresh-session opening

The rule: a session gets the brief when Squawk opens it fresh (not a native resume) on a run that
already has prior work, meaning an earlier session that produced assistant output. The table lists
the paths.

| Trigger | Runner | Prior work | Brief |
| --- | --- | --- | --- |
| First session of a run | Any | No | No: the prompt is the task. |
| Provider retry before the first session | Any | No | No. |
| A workflow whose earlier steps never ran a session | Any | No | No. |
| Later workflow step (`session-runtime.ts:314` starts a new session) | Any | Yes | Yes. |
| Continue on another runner or account, or after the step's runner was removed (`continuation-admission.ts:370–383`) | Any | Yes | Yes. |
| A parent resumes a worker that has no session (`continuation-admission.ts:370–383`) | Any | When the worker ran before | Yes when it did. |
| Native resume falls back to a fresh session | antigravity (`antigravity-session.ts:274–288`), opencode (`opencode-server-runner.ts:741–772`), pi and omp (`pi-rpc-turn.ts:413–425`) | Yes | Yes, in `resumeFallbackContextPrefix`. The brief is read before each resume on these runners (`missingSessionOnResume: 'replaced'`), so each forge read there is limited to 300 ms instead of 3 s; a late one says "unavailable". |
| Native resume of a missing session | Claude (`claude-cli-runner.ts:267`), Codex (`codex-app-server-runner.ts:630–656`) | Yes | No fallback: the resume fails as today. |
| Root Continue without a session | — | — | Refused today (`continuation-admission.ts:112`). |
| Opening that starts with a native `/command` (`launch-context.ts:194–198`) | Any | Yes | The block is not prepended, so the command stays at character zero. The system prompt gets one line instead: "This task did work before this session. Run `hsq task brief` before you act." The event says `brief pointer (slash command)`. |

- Budget: 24 KiB for the whole block, framing included. Reserved first: the goal (first 4 KB of
  `run.task` and the step name) and the latest operator message before this session (first 4 KB).
  The message that the launch itself sends follows the block, so the block leaves it out. Then the
  report (at most 12 KiB), then the facts rendered within 6 KiB (lists cut from the oldest, with "+N more"),
  then the conversation tail: older operator messages, the latest 3 assistant texts and the latest
  answered card, newest first, each cut at 4 KB, until the budget is used. What does not fit is cut
  in that reverse order: tail first, then facts, then report; the reserved parts are never cut.
- `brief` becomes a reserved context id. The brief is counted first against the session context
  budget (`session-context.ts:359–375`); `context.yaml` rules get the rest.
- The event `session context: brief applied (<bytes> B)` is recorded after the runner adapter has
  sent an opening that contains the block, not when the adapter reports the session (pi and
  opencode report it before sending, `pi-rpc-turn.ts:418–425`, `opencode-server-runner.ts:757–772`).
  A successful native resume records nothing.
- The system prompt says once: "When your opening message has a `brief` block, it is how this task
  stood when this session started."

## Tool-list kinds

`squawk_report` is served by the Squawk MCP server beside `squawk_wait`. It joins the Squawk tool
list in `squawkNames` (`tool-grant-parity-cells.testkit.ts:81–84`), so the `{squawk-mcp}` and
`{squawk}` placeholders of every golden gain it.

| Case (`TOOL_GRANT_CASES`) | Emitted runner flags | `squawk_report` callable at shipped defaults |
| --- | --- | --- |
| TG1 an unset grant | Each runner's TG1 golden, with `squawk_report` added where its Squawk placeholder expands | Wherever `squawk_wait` is |
| TG2 the step default | Each runner's TG2 golden, same addition | Wherever `squawk_wait` is |
| TG3 a list inherited from another runner's default | Each runner's TG3 golden, same addition | Wherever `squawk_wait` is |
| TG4 a hand-written copy of the default | Each runner's TG4 golden, same addition | Wherever `squawk_wait` is |
| TG5 the default plus a built-in | Each runner's TG5 golden, same addition | Wherever `squawk_wait` is |
| TG6 the default plus an `mcp__` name | Each runner's TG6 golden, same addition | Wherever `squawk_wait` is |
| TG7 a narrowed list | Claude `--allowedTools Read,Grep,{squawk-mcp}`; OMP `--extension omp-ci-wait.mjs --tools read,grep`; others per their TG7 golden | Wherever `squawk_wait` is; antigravity denies per its golden |
| TG8 an empty list | Claude `--tools "" --allowedTools {squawk-mcp}`; OMP `--no-tools` (no Squawk tools, `omp-runner.test.ts:182`); others per their TG8 golden | Claude: yes. OMP: no, as `squawk_wait` |
| TG9 the step default with a `bashAllowlist` | Each runner's TG9 golden (Bash restricted), same addition | Wherever `squawk_wait` is |
| TG10 an unset grant with a `bashAllowlist` | Each runner's TG10 golden, same addition | Wherever `squawk_wait` is |

The rule: `squawk_report` is callable exactly where `squawk_wait` is, on every runner and case. No
runner gets a new flag. The golden cells pin each case on each runner; a session without
`squawk_report` simply has no report, and the brief shows "No report yet".

## Saved data

| Saved data | After the change |
| --- | --- |
| User `context.yaml` rules with `id: brief` | Skipped with the reserved-id error, as `id: handoff` is today. Breaking (`!`); the docs say so. |
| Runs without `report` | "No report yet" in the brief; nothing on Overview. |

## Crash consistency

| Transition | Persisted writes in order | Interruption | State left | Recovery |
| --- | --- | --- | --- | --- |
| Accept a report | 1. run row: `report` with `updatedAt` and fingerprint, committed at once | Before 1 | Old report | The tool answered nothing; the agent's retry writes it. |
| | | After 1, before the answer | New report | The retry gets `unchanged` unless it declares a superseded stage again. |
| Repeated recovery | — | — | — | Not needed: one write, no recovery step. |
| No live session | — | — | — | Readers use the run row; no session is needed. |

## Report record

| Case | Behavior |
| --- | --- |
| Writer and authority | Only the task's own session, through `squawk_report`. Operators and other tasks cannot write it. |
| Unfinished record | Not possible: one committed write. |
| Record from another writer | Not possible: the tool writes the calling session's run. |
| Older format | Runs saved before this change have no `report`: "No report yet". |
| Absent or unreadable | The decoder drops an invalid `report` and keeps the run; the brief shows facts only. |

## Both ends

Reader R reads target T's brief or headline.

Reader R's state:

| R's state | Full brief | Headline in discovery |
| --- | --- | --- |
| Operator (cockpit or operator CLI) | Any T | Any listed T |
| Task actor, running or waiting | As §4 | As today's discovery |
| Task actor not active (settled, stopping, deleted) | Refused by the actor check (`task-actor-policy.ts:192–195`) | Refused as today |
| Messaging off on R | Unchanged (brief access does not use messaging) | Refused as today |
| Unreadable R record | Refused, `unavailable` | Refused as today |

Target T's state:

| T's state | Full brief (operator, self, parent) | Headline in `hsq message tasks` (peer) |
| --- | --- | --- |
| queued, running, waiting, Finish pending, stopping | Report and live facts | Listed as today, with headline |
| review, done, failed, cancelled | Report, facts, **Final note** when done | Listed as today (discovery includes settled roots), with headline |
| Worktree removed | Git facts from the branch ref; "branch deleted" when gone | Unchanged |
| Deleted, history deletion pending | `404` | Not listed |
| Restart | Read from the run row | Unchanged |
| Other process owns T | Read-only read of the run row, as other `GET /runs/:id/*` routes | Unchanged |
| Unreadable record | The decoder drops an invalid `report`; the brief shows facts only. A run that does not decode: `unavailable` | Listed without headline, or not listed, as today |
| Messaging off on T | Unchanged | Listed with `accepts: false`, without report fields |
| Settled, stopping or finishing T with messaging on | Unchanged | Listed with `accepts: false` and with report fields |

## Lock and ownership

| Path | Locks or claims taken | Owner check, and its result for a missing or unreadable record |
| --- | --- | --- |
| `squawk_report` write | The run-family fence of the session's own run, as every run-row write | The session's run id; a missing run refuses with `unavailable` |
| Brief read by an operator | None | Missing: `404`; unreadable: `unavailable` |
| Brief read by a task actor | None | Self, or `mayOperate` (supervisor or family holder); a missing or unreadable target: `404` or `unavailable`, never another task's data |
| Discovery headline | None, as today | As today's discovery |

## Resume cases

| Case | What resumes it, and the step, session and runner | Brief |
| --- | --- | --- |
| Queued continuation across a restart | Same step, native resume on its runner | No, unless that runner falls back (table in §5). |
| Continuation with no session | A workflow step without a session starts fresh; a root Continue is refused | Yes for the step. |
| Mixed-runner workflow step | Next step, new session on its runner | Yes, with the earlier step's report. |
| Multi-step workflow resumed mid-way | The held step's session | As above. |
| Human Continue racing the automatic one | The first accepted Continue launches; the other is refused as today | The launching session gets the brief when §5 says so; it is read at launch. |

## Plan

1. Contract and store: the report schema, the run field, the decoder, `toRunSummary` fields.
2. `squawk_report` on every runner, the instruction paragraph, the `squawk_done` reminder.
3. Facts reader and text renderer; `GET /runs/:id/brief`, `hsq task brief`, `task_status includeBrief`,
   discovery fields, the route allowlist.
4. Fresh-session opening, the reserved id, budget, and the lifecycle event.
5. Cockpit: the report on Overview, `GET /runs/:id/report-changes`, the headline on Working and
   Finished rows.

Slices 1–3 and 5 can run beside the decision cards work. Slice 4 shares `session-events.ts`,
`launch-context.ts` and `session-context.ts` with the journal removal, which starts after it.
