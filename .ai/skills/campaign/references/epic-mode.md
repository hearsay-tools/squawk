# Epic mode

The planner owns the epic's approved plan, phase dependencies and phase exits.
Each phase runs the campaign loop in its own coordinator task. When the project's
worker grant allows nested isolated workers (a 3-hop grant), the planner starts
each phase coordinator directly as a supervised worker; otherwise the owner
starts a separate root task from a `start_task` card. This separates planning
from day-to-day worker supervision. Product decisions stay with the owner; the
planner relays approved decisions and coordinates their effect on the plan.

## Who asks the owner

| Mode | Question or gate | Who asks | How |
| --- | --- | --- | --- |
| Either | Scope or product question from a phase | The phase coordinator | A request to the planner, never a direct owner ask. The planner answers from approved decisions. For a new product decision, the planner asks the owner with its own `squawk_ask`, then replies. |
| Supervised worker coordinator (3-hop grant) | Owner-only gate: an owner path ([land-pr](../../land-pr/SKILL.md) step 6), an acceptance-criterion/phase exception, or a `merge_pr` card | The coordinator notifies the planner; the planner asks the owner | Worker `squawk_ask` and `squawk_action` route to the planner as lifecycle notices. The planner surfaces the exact gate or `merge_pr` card to the owner with its own `squawk_ask` / `squawk_action` (a `merge_pr` card carries the coordinator's `brief` and `expectedHeadSha` unchanged), waits for the owner's decision, and answers the coordinator (`task_send` / `hsq worker answer` or `hsq message reply`) with the owner's recorded decision. |
| Peer root coordinator (fallback) | Owner-only gate: an owner path, an acceptance-criterion/phase exception, or a `merge_pr` card | The coordinator that owns the gate | Its own `squawk_ask` / `squawk_action` to the owner. A `squawk_ask` answer counts only for the task that asked; the planner never relays it and replies that the coordinator must ask. |

## Before the first phase

1. Read the epic, relevant specs/ADRs and current main. Explore with governed
   read-only workers when useful, including cross-cutting constraints.
2. Use the repo's planning skills to resolve missing design. For features,
   follow [feature readiness](feature-delivery.md#readiness); for cleanup,
   confirm [the neutral contract](cleanup-worker-brief.md). Record the plan in
   `.ai/specs/`, with an ADR when required. Get the owner's approval for a new
   plan; use an existing approved plan after checking its freshness.
3. For each phase, name the slices, dependencies, preserved guarantees, checks,
   evidence owner and exit on integrated main. Each intermediate main must
   remain usable at shipped defaults. Resolve dependency cycles before dispatch.
4. Find each structural criterion: an epic criterion that claims a property of
   a whole set or of the whole repository ("only", "every", "all", "no"). No
   slice diff or diff-scoped review can show that one holds. For each, name an
   executable check (a script or test and its command) and put it in the first
   slice of Phase 1. If main does not pass it yet, the check records a
   known-gap list; name where the list lives. A structural criterion without
   an executable check is not ready: rewrite it with the owner before approval.
5. File the epic/sub-issues when needed under the repo's issue-authoring rules.
   Have a governed worker publish the approved spec as a docs PR and review it
   before land-pr. Keep the planner checkout aligned with main so later
   fast-forwards work after squash merges. Land the spec before implementation.

Done when the current approved spec is merged, every phase has a checkable
exit and every structural criterion has an executable check in Phase 1. Design approval does not grant merge authority.

## Each phase

1. **Draft.** Prepare issue drafts from the spec: work type, done line, scope,
   expected regions, contracts and prerequisite release checks. Drafting can
   overlap the preceding phase.
2. **Verify.** After prerequisites are accepted on main, have a governed
   read-only worker check every draft against that code and the approved plan.
   Collect its latest result and apply corrections. Changed product scope
   returns to the owner before filing or dispatch.
3. **File.** File the verified issues as epic sub-issues, with board and labels.
   Update the phase's dependency/wave table. Land material plan updates before
   affected implementation starts.
4. **Start.**
   - **Supervised coordinator (preferred when the active `spawnGrant` permits
     every required layer):** confirm the active grant allows the root planner
     to spawn `owned-isolated` coordinators (Hop 1), allows each coordinator to
     spawn `owned-isolated` implementation workers (Hop 2), and allows
     implementation workers to spawn `shared` pre-PR reviewers (Hop 3). When
     all three hold, spawn the phase coordinator directly from this planner
     task with `hsq worker spawn --baseline parent-head --workspace isolated
     --request-id <UUID> --context-file <prompt-file> '<task>'` (or `task_start`
     with `workspace: "owned"`), carrying any runner/model/effort override from
     the owner's policy. The owner does not need to start a separate task.
   - **Fallback when any required level is missing from the active
     `spawnGrant`:** propose a root coordinator with an operator card:
     `squawk_action` with action `set`, kind `start_task`, a `title` such as
     `Epic <N> phase <M> coordinator`, `blocking: true`, `notify: "while-open"`,
     and a payload holding the prompt below as `task` and a freshly discovered
     `runner`, `model` and `effort`. The owner submits the card in the cockpit,
     and the card's outcome names the new task's `taskId`.
   - When the owner wants one flat task with no phase coordinator, run each
     phase yourself with the campaign loop, in order, after the previous phase
     exit holds.
5. **Wait.** Keep one long wait per active coordinator:
   - For a supervised coordinator: `task_wait` on its worker id with a
     7200-second timeout (or `hsq worker wait <coordinator id> --timeout-seconds
     7200`).
   - For a peer root coordinator: `task_wait` on its `taskId` with a
     7200-second timeout (or `hsq message wait --peer <coordinator id>
     --timeout-seconds 7200`), rather than renewing 30-minute waits.
   Send each coordinator request with `--timeout-seconds 7200`; the recipient
   sees the deadline in the message header, so the text needs no deadline line.
   Answer coordinator questions and surface owner-only gates/cards as
   [Who asks the owner](#who-asks-the-owner) says. If a supervised coordinator
   reports a main-CI failure, run `hsq message tasks` yourself to locate or
   establish the named repair task (workers cannot list peers) and report it
   back. Prepare the next phase while this one runs, then repeat its
   verification against main.
6. **Accept.** Read the coordinator's report and recheck the phase exit on main.
   For a supervised coordinator, collect its latest settled result
   (`task_result` / `hsq worker collect`) and destroy it (`task_remove` /
   `hsq worker destroy`) once the phase exit is accepted and its artifacts are
   preserved. Record SHA, acceptance evidence, metrics when relevant and scope
   changes in the epic body. Shared notes keep only lessons absent from the
   repo, under their own rules. A merged issue list alone does not pass a
   feature phase.
7. **Run structural checks.** At every phase exit, run each structural check
   on main and record its output with the phase evidence. A gap missing from
   the known-gap list fails the exit: it needs a repair. Before the next phase
   starts, give each remaining gap a slice in a named later phase. The last
   phase exit needs an empty gap list.

Done when the phase exit holds on main and its evidence is recorded. Continue
without asking for routine scheduling decisions. An unreachable exit needs a
repair or owner-approved plan change. Close the epic only after every required
phase is accepted and owned workers are collected and destroyed.

## Coordinator prompt

```text
/campaign in batch mode: coordinate one phase.

Epic <repository-qualified issue>, Phase <N>: <explicit issue list>.
Approved spec: <path and revision>; read <sections> first.
Work types: <per-issue cleanup or feature>.
Prerequisites accepted on main <SHA>: <conditions and evidence>.
Phase exit: <integrated checks, evidence owner and acceptance criteria>.
Structural checks: <per criterion: command and known-gap list; run each on
main at the phase exit and report new and remaining gaps, or none>.

Controls: <carry forward the owner's worker policy and any fallbacks; omit
when unspecified>, at most <k> live workers, hot-file control <value>.
Merge authority: <owner's explicit grant and source, or "The owner
merges each PR">. Product decisions stay with the owner.
Phase exceptions: <owner-approved exceptions and dates, or none>.
Previous brief/state: <task id and state.json path, if present>.

Planner task: <id>. Report with hsq message progress when the phase is
accepted: merged PRs, main SHA, exit evidence, metrics, scope changes,
exclusions, blockers and friction. Route scope and product questions as
explicit requests to the planner, never directly to the owner. Send each request with
--timeout-seconds 7200 (the default is 600); the recipient sees the deadline in
the message header. Acceptance of a message is not a decision reply.
For owner-only gates (land-pr owner paths, acceptance-criterion exceptions,
owner merge_pr cards): if you run as a supervised worker of the planner, raise
them to the planner (squawk_ask / squawk_action or an explicit request) so the
planner surfaces them to the owner and relays the recorded decision. Give the
planner the `brief` and `expectedHeadSha` of a merge_pr card: a card without them
is refused. If you run as a separate root task, ask the owner directly with
squawk_ask / squawk_action.
If main CI fails and you run as a supervised worker (cannot run hsq message tasks),
notify the planner so it locates or establishes the named repair task. At admission,
run node .ai/skills/auto-merge/check.mjs --paths <expected files> for each slice
and obtain any required owner approval before you dispatch it.
```
