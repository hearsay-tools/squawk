# Task brief
Status: draft

## Goal

One record tells anyone who returns to a task where it stands: the operator after a few hours, a
fresh agent session after a runner switch, and a peer task that looks for related work. It has two
parts:

- **Facts** that Squawk reads itself when someone asks: pull requests and their checks, workers,
  open cards and waits, branch and commits, artifacts, `HSQ_TASK_DIR` files, time and tokens.
- **A report** that the agent writes in fixed short sections, sent with calls it already makes:
  a headline, where it stands, done, next, decisions with reasons, risks, evidence.

Squawk shows the brief three ways: a **Report** tab in the task thread (HTML), a headline on task
rows and in `hsq message tasks`, and plain text from `hsq task brief <id>`. A fresh session gets the
text in its opening message.

Why: the operator returns to a task and must either ask for a progress update or read the
transcript. The handoff journal was meant to carry this and did not (see
[Retire the handoff journal](2026-12-22-retire-the-handoff-journal.md)): agents skip a file they are
told to maintain, but they always fill the fields of the lifecycle call that ends their turn.
The one fresh session in the audit (task `d08a932a`, antigravity → Claude) recovered its context by
reading a 3.8 MB NDJSON file.

## Out of scope

- Removing the handoff journal and adding `HSQ_TASK_DIR`: [Retire the handoff journal](2026-12-22-retire-the-handoff-journal.md). It starts after this spec ships.
- Card views, card attachments and the pull request decision brief: [Decision cards](2026-12-22-decision-cards.md).
  The report's `evidence` uses that spec's attachment refs once they exist; until then, artifact
  links and URLs.
- Squawk rotating sessions to save context. Native compaction works: one root ran 23 hours through
  37 compactions.
- A summary written by a model at read time. The operator chose agent-written fields.
- A progress card. Every open card marks the task "needs you" and notifies.

## Done when

- **Outcome:** A task whose agent passed `report` on `squawk_wait` shows a **Report** tab with the
  agent's sections, the live facts and "updated N ago"; its task row shows the headline; a root task
  running `hsq message tasks` sees it; `hsq task brief <id>` prints the same as text. A fresh
  session on a run with an earlier session (another runner, a lost native session) opens with the
  brief and the last messages, and the transcript has a `session context: brief applied` event.
- **Proof:** contract tests for the report schema and its limits; unit tests for the text renderer,
  the lifecycle calls that carry `report`, discovery, and the fresh-session opening on each runner's
  fallback path; browser E2E screenshots of the Report tab and a task row at desktop size and at
  360 × 640, light and dark.
- **Failure:** A `report` that breaks a limit does not block the call: the wait, question or done
  is still accepted, the old report stays, and the answer carries `report: { accepted: false, error }`.
  A native resume gets no brief. A task with no report shows the facts and "No report yet".

## 1. The report

```ts
// packages/contract/src/task-report.ts
taskReportInputSchema = z.object({
  headline: z.string().trim().min(1).max(120),           // one line, shown on rows and to peers
  state: z.string().trim().max(800).optional(),          // where it stands, a short paragraph
  done: z.array(line).max(8).optional(),                 // line = string 1..200
  next: z.array(line).max(8).optional(),
  decisions: z.array(z.object({ what: line, why: line })).max(6).optional(),
  risks: z.array(line).max(5).optional(),
  evidence: z.array(z.object({ label: line, href: z.string().max(2_048) })).max(8).optional(),
}).strict();
```

- Stored on the run as `report: { ...input, updatedAt, seq }`. Each accepted report replaces the
  previous one whole. History is in the transcript: every accepted report is a `report` event.
- Markdown is allowed inline (code, links, emphasis) in `state` and lines; no headings, images or
  HTML. `href` takes `http(s)` URLs, cockpit artifact links and project paths; anything else is refused.
- Workers have reports too. A parent reads them through `task_status` and the brief.

## 2. How agents send it

- `squawk_wait`, `squawk_ask` and `squawk_done` take an optional `report` field with the schema
  above. No new tool, no extra call.
- Squawk validates `report` apart from the rest of the call. A refused report never refuses the
  call; the answer says why, so the agent can send it again with its next call.
- Order of writes: the report first, then the call's own effect. A crash between them leaves the new
  report and no wait; the agent's retry with the same `operation_id` registers the wait and writes
  the same report again, which changes nothing.
- The session instructions get one paragraph: "Send `report` with `squawk_wait`, `squawk_ask` or
  `squawk_done` when the task reaches a milestone (plan settled, PR opened, blocker found or
  cleared, before finishing). Write for a person returning after hours: a headline of one line,
  where it stands, done, next, decisions with their reasons, risks. Keep each item to one line. Do
  not repeat what Squawk shows: checks, workers, cards and commits are added for you."
- `squawk_done` on a root task without any report in its history answers with a reminder, not a
  refusal.

## 3. Facts

Computed when read, never stored. Each source fails alone: a missing forge or Git error shows
"unavailable" for that fact.

| Fact | Source |
| --- | --- |
| Pull requests, checks, review state, merge state, unresolved threads | The task's declared PRs (`HSQ:PR=`) and the existing PR checks cache |
| Workers | Owned workers: code, title, status, report headline |
| Open cards and waits | Card store, wait store |
| Branch, commits ahead of base, diffstat, autosave commits | Git in the task worktree, one `git log` and one `git diff --shortstat` |
| Artifacts | Published artifacts of the task |
| Notes | `HSQ_TASK_DIR` file names, sizes, modification times |
| Time and cost | Run start, last activity, tokens used |
| Staleness | Whether commits, PR state or workers changed after `report.updatedAt` |

## 4. Where it shows

| Surface | Content |
| --- | --- |
| Task thread **Report** tab | Headline, state, done, next, decisions, risks, evidence, then the facts. "Updated N ago", and a "changed since" note when Staleness is true. Light by default. **Publish** saves an HTML snapshot as a task artifact. |
| Task rows (Tasks, sidebar) | The headline replaces today's Progress log preview line. |
| `hsq message tasks` | Each entry adds `headline` and `reportUpdatedAt`. |
| `hsq task brief <id>` and `task_status { include: ['brief'] }` | The brief as Markdown text: report, facts, notes list. |
| Fresh-session opening message | `<cezar-context id="brief">`: the brief plus the conversation tail (§5). |

Authority: an operator reads every brief. A task reads its own, its workers', and its peer root
tasks' in the same project, the same set it may message. A worker reads its own and its parent's.

## 5. Fresh-session opening

A session is fresh when Squawk starts it without native resume on a run that already had a session:
a later workflow step on another runner, a runner or account switch, a native resume that fell back
(`resumeFallbackContextPrefix`), or a Continue with no session.

- The opening message starts with the brief, then the conversation tail: every operator message of
  the run, the latest 3 assistant texts, and the latest answered card. Each entry is cut at 4 KB, and
  the block at 24 KB, oldest entries first.
- The first session of a run gets no brief: the prompt is the task.
- Squawk always records `session context: brief applied (<bytes> B)`, including on the fallback
  path, which records nothing today (`session-events.ts:248–253`, `recordEvent: false`).
- The system prompt says once: "When your opening message has a `brief` block, it is how this task
  stood when this session started."

## Cross-run record

The report is a record that later sessions and other tasks read.

| Case | Behavior |
| --- | --- |
| Writer and authority | Only the task's own session, through its lifecycle calls. An operator cannot edit it. |
| When final | Never final; the last accepted report wins. A done task keeps its last one. |
| Unfinished record | Not possible: one store write. |
| Record from another writer | Refused: the call carries the session's run id. |
| Older format | Runs saved before this change have no `report`: "No report yet". |
| Absent or unreadable record | The decoder drops an invalid `report` and keeps the run; the brief shows the facts only. |

## Resume cases

| Case | Brief |
| --- | --- |
| Queued continuation across a restart | Native resume when the runner can; else fresh with the brief. |
| Continuation with no session | Fresh: the brief. |
| Mixed-runner workflow step | Fresh: the brief, with the earlier step's report. |
| Multi-step workflow resumed mid-way | Same as above for the step that opens a session. |
| Human Continue racing the automatic one | Whichever launches; the brief is read at launch, so both see the same record. |

## Plan

1. Contract and store: the schema, the run field, the decoder, the `report` event.
2. Lifecycle calls carry `report`; session instructions paragraph.
3. Facts reader and text renderer; `hsq task brief`, `task_status include brief`, discovery fields.
4. Fresh-session opening and its lifecycle event.
5. Cockpit: Report tab, row headline, Publish.

Slices 1–2 and 5 can run with the decision cards work; slices 3–4 share `session-events.ts` and
`launch-context.ts` with the journal removal, so that work waits.

## Evidence

- Audit: task `@7346` (`d08a932a`), 2026-12-21; verified by `@7346.1` and `@7346.2`.
- Operator decisions, 2026-12-22: agent-written structured fields; one spec for the brief and the
  fresh-session opening; discoverable by peer tasks.
