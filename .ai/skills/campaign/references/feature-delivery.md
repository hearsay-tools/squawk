# Feature delivery

This path includes new features and behavior-changing fixes. Its contract is
the approved behavior and the guarantees that must survive.

## Readiness

Use `plan-issue` and `refine-scope` for product decisions, the design gate and
plan freshness. An epic plan can supply shared decisions, but each slice still
needs a current, executable handoff. A raw issue list is not an approved plan.
If a required planning skill is unavailable, name that blocker before dispatch.

For each slice, record:

- The approved plan revision, user-visible result and explicit scope limits.
- Preserved guarantees and intentional behavior changes. An existing test's
  expected outcome changes only with the named guarantee, its replacement and
  the approval that authorizes it (AGENTS.md).
- Acceptance criteria mapped to checks, including integration checks shared
  with other slices. Name who runs each check and at which phase exit.
- Interfaces, stored-state changes, dependencies and release conditions.
- Behavior on main after this slice alone, at shipped defaults. If it cannot
  work safely before another slice, change the cut or order before spawning.
- Trusted-gate exceptions the slice needs, such as a `crossPackageExceptions`
  entry. CI judges a pull request with main's copy of the gate, so each
  exception lands in its own pull request before the slice.

Put the [case tables](../../../specs/TEMPLATE.md#case-tables) that
[CODE_REVIEW.md § Changing working behavior](../../../../CODE_REVIEW.md#changing-working-behavior)
requires in the approved plan.

A slice that adds or changes a process or proof lifecycle is **design-first**:
for example a detached process, an orphan reprobe, a keeper or lease release,
or crash or restart recovery. Before dispatch, its approved plan carries the
state model that [Class-fix escalation](#class-fix-escalation) defines and
the applicable case tables. The brief carries the state model in full, and
its `Deliver` and `Preserve` lines name the case tables. Apply the **Design**
role in the [worker model policy](../SKILL.md#worker-model-policy) from
the first dispatch.

Preserve zero config: a default-off replacement does not preserve an existing
working path.
Use the relevant ADRs and area rules for compatibility, recovery and API shape.

Done when every criterion has an evidence path, every prerequisite has a
release check, and product decisions that affect implementation are resolved.

## Worker brief

Fill this with the admitted item's facts. Use the existing implementation
workflow; the cleanup shortcut does not apply. Coordinator-owned administration
below is the campaign-specific override to that workflow.

```text
Implement <repository-qualified issue> from approved plan <path/comment and
revision>. Read <shared epic decisions> and <relevant area rules/ADRs> first.
Coordinator: <run id>. Merge authority: <owner's words, or "The owner merges">.
PR-opening gate: coordinator actual-overlap release check for every ready branch,
even without a predicted hot file. Report a complete committed head and readiness
evidence; request release and
open only after an explicit reply for that head. A changed head or base
invalidates release: request a fresh check under campaign/references/hot-file-release.md.
Send every release and decision request to the coordinator with
hsq message request ... --timeout-seconds 7200: the default deadline is 600
seconds, and the coordinator may be waiting on the owner. The deadline is the
flag; text in the message does not set it.

Use <implement-issue id, or: read and follow <SKILL.md path>; the skills it
names are in the sibling folders, and a skill read from there counts as
installed and listed in this session> from its current approved Plan handoff. Follow its
verification, code-quality, PR-body and PR-checks rules. The coordinator owns
the issue claim, board, labels, landing and friction posts. Send required label
requests to it before the first push that needs them. Open the PR ready, not
draft. Read auto-merge before opening the PR; owner-merge mode
requires owner review, and this worker leaves landing to the coordinator/owner.

Review round: commit and run npm run prepr -- --static before the push and PR
step (if lint lowers any baseline file, commit it and rerun
npm run prepr -- --static so both phases report the same head SHA). Then run
one review round on the committed head in parallel with the Squeal test wait.
Run the worker spawn command of the pre-PR review rule in your prompt as it is,
with a new request id. From a worker it starts a shared-workspace worker in
this worktree. The task names the branch, the head SHA from git rev-parse HEAD
and the base. It names the PR when one exists; else it says that none exists
yet. It says to read commits with git show and never check out, to change no
file, and to send the full report to its parent and then call squawk_done.
While the reviewer runs, run npm run prepr -- --tests-only (read-only Squeal
test wait; if it reports no daemon, run squeal start and rerun
npm run prepr -- --tests-only before accepting the gate, and do not export
snapshot-update variables such as UPDATE_RELEASE_SNAPSHOTS=1 during the round).
Do not edit the worktree while
the round runs: if --tests-only fails only on a missing test verdict or a load
timeout outside the change, run squeal status --wait 60000 <files> once or
squeal retry <files> --reason load without looping a timed-out wait
(docs/sdlc/ci.md § Squeal wait bound), then rerun
npm run prepr -- --tests-only with the reviewer still running; if fixing the
failure requires editing the worktree, run worker stop <id>, wait for
settlement, collect the result and destroy it before editing, then repeat from
--static. Otherwise run worker wait <id>.
End the turn only on parked: true. On done: true, collect the result.
Allow one hour from spawn. After a deadline or message, wait again if
needed, with --timeout-seconds no greater than the time left. If the hour
expires before settlement, count a failed round. Run worker stop <id>,
wait for settlement, collect the result and only then run worker destroy <id>.
Follow docs/sdlc/worker-delivery.md § Run a review round from a worker
for cancellation and retries.
A round is valid only when all three hold: worker collect <id> says settled
true and partial false; the reviewer's full report has arrived as a message
(the collected summary is not the report); and the collected result's changes
field is unchanged (docs/sdlc/worker-delivery.md § Run a review round from a worker). A
reviewer that failed, was cancelled, or settled with no report, and a round
whose changes field is changed or unavailable, is a failed round: run worker
destroy <id> and run the round again. Run worker destroy <id> before every next spawn: you
may have one outstanding worker.
A finding scored 5 or more: fix it, commit, and run one round on the fix only.
Findings scored 4 or lower do not block; list them in the PR body
(.ai/skills/auto-merge/SKILL.md § Arm it only after the review).
Class-fix escalation: when two rounds in a row, of any review source, each
find a new case of one state or lifecycle mechanism, stop patching cases.
For agent-instruction prose, when a second round finds another unhandled state
of the same product object, stop expanding prose, propose a product-side check,
and keep only the durable rule in text. Get scope and design approval before
implementing that check (CODE_REVIEW.md § Instruction prose escalation).
Before the next round, write a state model (every state, including unknown,
absent and terminal) and one class fix, and send both to the coordinator. A
finding that the last class fix covers but an input missed is widening, not a
new case; after a single-case patch, there is no widening. Record each round's
mechanism and case in the `decisions` of your task report (`squawk_report`).
campaign/references/feature-delivery.md
§ Class-fix escalation has the detail. When the
spawn is refused or after two failed rounds, run the same prompt in a native
subagent of your runner and say so in the PR body. docs/sdlc/worker-delivery.md § Run a
review round from a worker has the commands and the detail. git rev-parse
HEAD must still print the head SHA that the round's task named; else run the
round on the new commits. Then send the release request for that SHA; push and
open the PR only after the coordinator's reply. Run the round again on the new
commits after any later code change. A round on a pushed head while the PR is open: mark it
with node .github/scripts/pre-pr-review.cjs open|blocked|clean --pr <n> --repo hearsay-tools/squawk
(.ai/skills/auto-merge/SKILL.md § Show an open review round on the PR). Never add
the PR to the merge queue or remove it. A push refused with GH006 (the PR is
queued) goes to the coordinator as a request; do not dequeue and do not push again. Commit attribution follows your runner's
own prompt; this brief adds none.

Sandbox boundary: work that needs private credentials, endpoints or packages
stays on the host. Never tunnel or route traffic from an external sandbox back
into a host, localhost, home-network or private service (docs/workers.md § Work
outside the host).

Deliver: <acceptance criteria and evidence checks>.
Preserve: <existing guarantees>.
Intentional changes: <approved old-to-new behavior>.
Prerequisites accepted on main <SHA>: <release checks and results>.
Shared contracts/resources: <names and permitted changes>.
Expected regions: <files and ranges, as estimates rather than an export ban>.
Integration evidence: <checks, owner and phase exit>.

Use meaningful commits and send a progress message after each with its SHA,
scope and evidence. Request a coordinator decision before changing approved
behavior, a shared contract, acceptance criteria or a dependency. Wait for an
explicit reply; keep any independent in-scope work moving meanwhile.

Run the applicable checks from AGENTS.md § Validation and
CODE_REVIEW.md § Changing working behavior. Use Squeal for
covered suites, and run build, typecheck and packaged checks when required.
For a regression fix, prove the regression fails at proof_base and passes
with the fix. Record preserved guarantees when changing a test's expectation.

Report the PR, head, criterion-to-check results, changed contracts,
limitations and friction. Fix in-scope CI/review findings; report inherited
failures with evidence. Register a PR wait. Rebase only when the coordinator
requests it, push with --force-with-lease, then refresh affected evidence. If
your baseline was another PR's head and that PR was squash-merged, restack with
npm run restack -- <that PR> (docs/sdlc/worker-delivery.md § Stacked and
overlapping branches), never a plain merge or rebase of origin/main.

When checks and review are clear, report readiness at the exact head and
finish the worker with squawk_done. A settled worker can be resumed for review
or repair. Keep the branch on cez/<id8> and send a task report with
squawk_report at each milestone.
```

## Review

Read every commit and compare the full diff with the approved behavior. For
each acceptance criterion, inspect the evidence and its limits. Trace shared
contracts into their consumers; use the Reader sweep for names and defaults.
Check the preserved guarantees and relevant plan case tables, including
failure, restart and absent-input cases when the mechanism needs them.

An additive feature need not fail the whole old suite: demonstrate its new
behavior at the appropriate boundary. A regression fix still needs the repo's
red/green proof. Test changes must preserve unrelated guarantees.

Done when every criterion and preserved guarantee is accounted for at the
current head, required findings are resolved, and cross-issue checks have an
assigned owner and phase exit. A deferred check may hold phase acceptance;
it cannot stand in for a required pre-merge check.

## Class-fix escalation

Both workers and the coordinator apply this rule, on every review source:
the pre-PR review round, the coordinator's review and PR review threads. The
cleanup brief applies it too.

For agent-instruction prose, apply
[CODE_REVIEW.md § Instruction prose escalation](../../../../CODE_REVIEW.md#instruction-prose-escalation):
when a second review round finds another unhandled state of the same product
object, stop expanding the prose, propose a product-side check that enforces the
invariant, and keep only the durable rule in text. Get the required scope and
design approval before implementing the check. The state-model and report rules
below still apply; they do not authorize a product change outside approved scope.

- A **mechanism** is one state or lifecycle question, such as when a list
  loads, who owns a reprobe, or when an ask is stale.
- A **new case** is a finding that the last fix's rule does not cover: a
  state, transition or owner that the fix did not name.
- **Widening** is a finding that the last **class fix** covers, reached by an
  input or a path that the fix missed. Fix it inside that class fix. It is not
  a new case. After a single-case patch there is nothing to widen: every
  further case of the mechanism is a new case.

When two review rounds in a row each find a new case of the same mechanism,
stop patching single cases. Before the next round, the worker writes a
**state model** of the mechanism: every state, including unknown, absent and
terminal; each transition and who or what fires it; and the behavior at
shipped defaults. Then it makes one class fix that covers the model, commits
it, and sends the model and the commit SHA to the coordinator. The coordinator
checks the model against the findings before the next round starts. The count
of rounds with a new case restarts at the class fix. The worker records each
round's mechanism and new case in the `decisions` of its task report. The
coordinator passes the old worker's brief (`hsq task brief <id>`) to a
replacement worker, so the count continues.

A new case after the class fix shows that the model is wrong. The worker sends
it to the coordinator as a design question under step 4 of the
[campaign skill](../SKILL.md#4-review-and-resolve), not as another patch.
This rule does not change the auto-merge review-round limit for never-list
paths.
