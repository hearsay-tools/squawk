# Task brief
Status: draft

## Goal

One record tells anyone who returns to a task where it stands: the operator after a few hours, a
fresh agent session after a runner switch, and a parent checking its workers. It has two parts:

- **A report** that the agent writes in fixed short sections with a new `squawk_report` tool at
  milestones: a headline, where it stands, done, next, decisions with reasons, risks, evidence.
- **Facts** that Squawk reads itself when someone asks: pull requests and their checks, workers,
  open cards and waits, branch and commits, artifacts, `HSQ_TASK_DIR` files, time and tokens.

Squawk shows it as a **Brief** tab in the task thread, as the headline on task rows, as headline and
state in `hsq message tasks`, as text from `hsq task brief <id>`, and in the opening message of a
fresh session.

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
- A report field on `squawk_wait`, `squawk_ask` or `squawk_done`. Their strict schemas, 16 KiB
  transport cap and retry hashes (`wait-registration.ts:16–31`) would let a bad report refuse a wait
  or a finish. The operator chose a separate tool.

## Done when

- **Outcome:** After an agent calls `squawk_report`, the task's **Brief** tab shows its sections, the
  live facts and "updated N ago"; its task row shows the headline; a peer root task running
  `hsq message tasks` sees the headline, state and update time; `hsq task brief <id>` prints the
  brief as text. A fresh session on a run that had an earlier session opens with the brief, and the
  transcript has `session context: brief applied (<bytes> B)`.
- **Proof:** contract tests for the report schema and limits; unit tests for `squawk_report`
  (accept, refuse, repeat), the text renderer and its budget, discovery fields, the route's
  authority, and the fresh-session opening for each trigger in §5; browser E2E screenshots of the
  Brief tab and a task row at desktop size and 360 × 640, light and dark.
- **Failure:** A report over a limit is refused by `squawk_report` with `invalid_report` and the
  issues; the earlier report stays. A peer task asking for another root's full brief gets
  `403 denied_scope`. A native resume gets no brief.

## Evidence

- Audit: task `@7346` (`d08a932a`), 2026-12-21; verified by `@7346.1` and `@7346.2`.
- Spec review by the same two, 2026-12-22: report on lifecycle calls is unsafe (strict schemas,
  retry hashes); fresh-session paths differ per runner; peer authority must not widen.
- Operator decisions, 2026-12-22: agent-written structured fields; one spec for the brief and the
  fresh-session opening; a separate `squawk_report` tool; peers see headline, state and update time;
  the full brief goes to the operator, the task itself and a parent for its workers.

## 1. The report

```ts
// packages/contract/src/task-report.ts
const line = z.string().trim().min(1).max(200);
taskReportSchema = z.object({
  headline: z.string().trim().min(1).max(120),   // one line: rows, peers
  state: z.string().trim().max(800).optional(),  // where it stands, a short paragraph
  done: z.array(line).max(8).optional(),
  next: z.array(line).max(8).optional(),
  decisions: z.array(z.object({ what: line, why: line })).max(6).optional(),
  risks: z.array(line).max(5).optional(),
  evidence: z.array(z.object({ label: line, href: z.string().max(512) })).max(8).optional(),
}).strict();   // whole report at most 12 KiB JSON-encoded
```

- Stored on the run as `report: { ...fields, updatedAt }`, one store write. Each accepted report
  replaces the earlier one whole. History needs no extra event: the transcript already holds each
  `squawk_report` tool call with its input.
- Inline Markdown (code, links, emphasis) in `state` and lines; no headings, images or HTML. `href`
  takes `http(s)` URLs, cockpit artifact links and project-relative paths; anything else is refused.
- Every task has one, workers included. A parent sees its workers' headlines in its own brief.
- `squawk_done.summary` stays the one-line close note. The Brief tab shows it as **Final note**
  when the task is done.

## 2. `squawk_report`

- A new Squawk tool on every session, beside `squawk_wait`. Input: the report fields and an optional
  `operation_id`. Transport cap 16 KiB.
- Answer: `{ ok: true, updatedAt }`, `{ ok: true, unchanged: true }` when the report equals the
  stored one, or `{ ok: false, code: 'invalid_report', issues }`.
- `operation_id`: Squawk keeps the last 8 per run. A repeat of a known id is a no-op that returns the
  first answer, so a late retry cannot overwrite a newer report.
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
| Staleness | Commits, PR state or workers changed after `report.updatedAt` | — |

## 4. Where it shows, and who may read it

| Surface | Content | Who |
| --- | --- | --- |
| Task thread **Brief** tab, `/tasks/:id/brief` | Report sections, then facts. "Updated N ago", a "changed since" note when stale, **Final note** when done. Light by default. **Publish** saves an HTML snapshot as a task artifact, which opens as the existing artifact tab (`/tasks/:id/report/:artifactId`). | Operator |
| Task rows (Tasks, sidebar) | The headline, in place of the removed Progress log preview line | Operator |
| `hsq message tasks` | Each entry adds `headline`, `state` and `reportUpdatedAt` (added to `toRunSummary`, `contract/src/runs.ts:737`) | Unchanged gate: root tasks, messaging on, same project (`task-discovery.ts:13–15`) |
| `GET /runs/:id/brief`, `hsq task brief <id>`, `task_status { includeBrief: true }` | The brief as Markdown | Operator; the task itself; a parent for its owned workers (existing `mayOperate`, `task-actor-policy.ts:185–191`). Added to `TASK_ACTOR_ALLOWED_ROUTES`. A worker does not read its parent's. |
| Fresh-session opening | `<cezar-context id="brief">` (§5) | The session's own task |

The cockpit restores no client state for the tab beyond its URL.

## 5. Fresh-session opening

| Trigger | Runner | Brief |
| --- | --- | --- |
| First session of a run | Any | No: the prompt is the task. |
| Provider retry before the first session | Any | No: still the first session. |
| Later workflow step (`session-runtime.ts:314` starts a new session) | Any | Yes. |
| Continue on another runner or account | Any | Yes. |
| Native resume falls back to a fresh session | antigravity (`antigravity-session.ts:274–288`), opencode (`opencode-server-runner.ts:741–772`), pi and omp (`pi-rpc-turn.ts:413–425`) | Yes, in `resumeFallbackContextPrefix`. |
| Native resume of a missing session | Claude (`claude-cli-runner.ts:267`), Codex (`codex-app-server-runner.ts:630–656`) | No fallback: the resume fails as today. |
| Root Continue without a session | — | Refused today (`continuation-admission.ts:112`). |
| Opening that starts with a native `/command` (`launch-context.ts:194–198`) | Any | Not prepended; the event says `brief skipped (slash command)`. |

- Content, in this order, inside a 24 KiB budget: the goal (always), the report, the facts, then the
  conversation tail: the latest operator message (always), then older operator messages, the latest
  3 assistant texts and the latest answered card, newest first, each cut at 4 KB, until the budget
  is used.
- `brief` becomes a reserved context id. The brief is counted first against the session context
  budget (`session-context.ts:359–375`); `context.yaml` rules get the rest.
- The event `session context: brief applied (<bytes> B)` is recorded when the opening is sent. On
  the fallback path it is recorded when the adapter reports `resumed: false`, not before, so a
  successful resume records nothing (`session-events.ts:248–253` keeps `recordEvent: false` for the
  speculative prefix).
- The system prompt says once: "When your opening message has a `brief` block, it is how this task
  stood when this session started."

## Crash consistency

| Transition | Persisted writes in order | Interruption | State left | Recovery |
| --- | --- | --- | --- | --- |
| Accept a report | 1. run row: `report` and the operation id, one transaction | Before 1 | Old report | The agent's retry (same `operation_id`) writes it. |
| | | After 1, before the answer | New report | The retry returns the first answer; nothing changes. |
| Repeated recovery | — | — | — | Not needed: one write. |
| No live session | — | — | — | The report is read from the run row; no session is needed to show it. |

## Both ends

Reader R reads target T's brief or headline.

| T's state | Full brief (operator, self, parent) | Headline in `hsq message tasks` (peer) |
| --- | --- | --- |
| queued, running, waiting, Finish pending, stopping | Report and live facts | Listed as today, with headline |
| review, done, failed, cancelled | Report, facts, **Final note** when done | Listed as today (discovery includes settled roots), with headline |
| Worktree removed | Git facts from the branch ref; "branch deleted" when gone | Unchanged |
| Deleted, history deletion pending | `404` | Not listed |
| Restart | Read from the run row | Unchanged |
| Other process owns T | Read-only read of the run row, as other `GET /runs/:id/*` routes | Unchanged |
| Unreadable record | The decoder drops an invalid `report`; the brief shows facts only. A run that does not decode: `unavailable` | Listed without headline, or not listed, as today |
| Messaging off | Unchanged | Not listed (as today) |

## Lock and ownership

The brief takes no lock. Writers: only T's own session writes `report`, through `squawk_report`,
which carries the session's run id; the run-family fence refuses another process's write. Readers:
the route checks `mayOperate` (self or ancestor) for task actors; a missing or unreadable target
record answers `404` or `unavailable`, never another task's data.

## Resume cases

| Case | What resumes it, and the step, session and runner | Brief |
| --- | --- | --- |
| Queued continuation across a restart | Same step, native resume on its runner | No, unless that runner falls back (table in §5). |
| Continuation with no session | A workflow step without a session starts fresh; a root Continue is refused | Yes for the step. |
| Mixed-runner workflow step | Next step, new session on its runner | Yes, with the earlier step's report. |
| Multi-step workflow resumed mid-way | The held step's session | As above. |
| Human Continue racing the automatic one | Whichever launches | The brief is read at launch; both see the same record. |

## Plan

1. Contract and store: the report schema, the run field, the decoder, `toRunSummary` fields.
2. `squawk_report` on every runner, the instruction paragraph, the `squawk_done` reminder.
3. Facts reader and text renderer; `GET /runs/:id/brief`, `hsq task brief`, `task_status includeBrief`,
   discovery fields, the route allowlist.
4. Fresh-session opening, the reserved id, budget, and the lifecycle event.
5. Cockpit: Brief tab, row headline, Publish.

Slices 1–3 and 5 can run beside the decision cards work. Slice 4 shares `session-events.ts`,
`launch-context.ts` and `session-context.ts` with the journal removal, which starts after it.
