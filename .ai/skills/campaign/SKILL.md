---
name: campaign
description: Orchestrate a set of issues or a phased epic with governed Squawk workers. Use for cleanup waves, feature delivery across dependent issues, or a whole epic through integrated acceptance.
---

# Campaign

Coordinate approved work through integrated acceptance. Workers implement;
you own dependencies, slots, scope review, phase evidence and worker cleanup.
Use the repo's planning skills for unresolved design and
[land-pr](../land-pr/SKILL.md) for PR landing.

Pick the mode from the prompt:

- **Batch:** a label, issue list or one epic phase. Run the loop below.
- **Epic:** the whole epic across phases. First read
  [epic mode](references/epic-mode.md); each phase has its own coordinator.

Pick a work type per issue. Cleanup preserves existing behavior; feature work
delivers approved behavior, including bug fixes. Mixed campaigns use both
paths. Read only the selected type's references at the step that needs them.

## Controls and state

Use the prompt's controls, with these defaults:

| Control | Default |
|---|---|
| Source | Required: a label, issue list or epic |
| Worker | Inherit the coordinator's runner, account, model and effort unless the [worker model policy](#worker-model-policy) specifies an override |
| Live workers | 4; start one minute apart to avoid startup rate limits |
| Hot file | Every ready branch needs coordinator PR-opening release from actual patch and semantic evidence; see [release check](references/hot-file-release.md) |
| Integration | Independent PRs into `main`, as the repo's branching binding requires |
| Merge | Owner merges; coordinator merges only with explicit permission |

A **hot file** is expected to be edited by two or more queued issues. Expected
regions are scheduling estimates, not release evidence. Shared contracts, stored
state and side-effect order determine
whether work is independent. Every worker requests the release check before
opening a PR, including when no hot file was predicted or an older brief says
`none`; unexpected overlap still needs comparison and directed precedence. Plans that require stacked PRs or a shared
integration branch return to planning for independently landable slices. A branch
that is stacked anyway restacks after its base squash-merges as
[Stacked and overlapping branches](../../../docs/sdlc/worker-delivery.md#stacked-and-overlapping-branches) says.

Keep `.ai/qa/campaign/state.json` in this worktree and link it from the `evidence` of
your task report (`squawk_report`).
Read [state](references/state.md) before inventory and on every resume. Record
each transition there, including the plan revision, worker baseline, reviewed
head, landing result and acceptance evidence. Reconcile it against Squawk, Git
and GitHub before resuming work.

### Worker model policy

For each implementation worker, check the campaign prompt first. If it has
no matching rule, check the project instructions. A rule can specify `inherit`
or a runner, model and optional effort for all items or for one role:

- **Design:** complex work, including every design-first slice.
- **Economy:** mechanical cleanup.
- **Standard:** other work.

If nothing matches or the choice is `inherit`, omit `--runner`, `--model`
and `--effort`. The project's pre-PR reviewer rule is separate.

Before an override, run `hsq discover runners` and
`hsq discover models --runner=<name>`. Discovery reports availability for
default accounts, not a capability ranking. Follow the session's account and
effort rules. If you cannot verify a requested setting, check any fallback
the owner specified the same way. If none works, block that item and report
the missing setting.

### Worker skills

Each runner account loads its own skills: repository skills from the tracked
`.agents/skills/`, and `apptension-sdlc` from that account's plugins. One skill
can have a different id on each runner, such as `implement-issue` or
`apptension-sdlc:implement-issue`. Before you pick a runner and account for a
brief that names a skill, read that account's list:

```sh
curl -s "$HSQ_COCKPIT_URL/api/v1/p/$HSQ_PROJECT_ID/runner-skills?runner=<runner>&account=<account>&refresh=1"
```

[Configuration § Skill lists and accounts](../../../docs/configuration.md#skill-lists-and-accounts)
describes the response. `source: unavailable` counts as missing. Name each skill
by the id the list returns.

When a skill is missing, prefer an account that lists it if the worker model
policy permits the switch. Otherwise give the worker your own installed copy:
put its `SKILL.md` path in the brief,
and tell the worker to read and follow it and to find the skills it names in
the sibling folders. Say in the brief that a skill read from that folder counts
as installed and listed in the session: skills stop when a skill they need is
missing from the session, and a read file does not join the runner's list.
Every other check in the skill still applies. Take the path from your own runner's list (`path`), or,
when your runner's list has no paths, from the base directory your runner shows
when it loads the skill. Never copy a skill's steps into a brief: the copy
drifts. Only a worker on this host can read the path. Record each item's
runner, account and skill source in state.

## 1. Admit work

Fetch `origin` and fast-forward this coordinator to `origin/main`; record its
SHA. Read each issue's body, comments, plan and open PRs touching its scope.
Classify each issue from a quoted acceptance criterion:

- **Cleanup:** confirm the behavior-neutral contract and measure the named
  target with [cleanup delivery](references/cleanup-worker-brief.md).
- **Feature:** use [feature delivery](references/feature-delivery.md) to check
  the approved plan, preserved guarantees and acceptance evidence.
- **Unclear:** ask the owner to resolve scope. An unattended automation leaves
  it out and reports why; it grants no product authority.

Approve each item's technical dispatch facts yourself within the approved
scope. A product change goes to the owner, through the epic planner when
present. The planner can relay an existing decision; a new product decision
still needs the owner. For a peer root coordinator, the planner never relays a
gate approval; for a supervised worker coordinator under a 3-hop grant, worker
asks route to the root planner, which surfaces owner-only gates to the owner
and relays the owner's recorded decision ([epic mode](references/epic-mode.md#who-asks-the-owner)).

Check each item's expected files with
`node .ai/skills/auto-merge/check.mjs --paths <file>...`. On
`OWNER APPROVAL NEEDED`, obtain owner approval before dispatch (via your own
`squawk_ask` as a root task, or via `squawk_ask` routed through the root
planner as a supervised coordinator) and record the answer in state;
[land-pr](../land-pr/SKILL.md) step 6 needs it. Ask again when a slice reaches
an owner path it did not list.

Done when each admitted item has a current plan, work type, acceptance checks
and dependencies. Each other item has an exclusion reason or named blocker.

## 2. Schedule

Map expected file regions on the recorded main SHA. List semantic dependencies
and shared resources as well as patch overlap. For each dependency, name the
condition that releases it: for example, a contract merged and its consumer
check passed on main. Topologically order the work; resolve cycles by changing
the approved slices before dispatch.

Different files can run together when they are semantically independent. Check
shared imports, pins and contracts even when text edits are disjoint. Use the
[release check](references/hot-file-release.md) for ready branches; no fixed
line distance or per-file worker cap decides release. The live-worker limit
still applies. Pair a change with many call sites only with work local to one module.

Plan deletion slices on one hot file as an ordered chain of independently
landable PRs into main. Dispatch a successor only after its predecessor merges
and integrated acceptance passes; then use the new main as its baseline. Do not
spawn successors merely to park them. Other independent work can fill free slots.

Done when every item has a region, prerequisite conditions and a slot order.
Post the plan and continue unless the prompt requires schedule approval.

## 3. Dispatch eligible items

For each free slot:

1. Confirm every prerequisite holds on current main. Claim the issue using the
   repo's board binding.
2. Fetch and fast-forward to main. When main or the plan changed, recheck scope,
   regions and prerequisite evidence against the open PRs. Record the new SHA.
3. Write the per-issue facts and the selected delivery brief under
   `.ai/qa/campaign/`: [cleanup](references/cleanup-worker-brief.md) or
   [feature](references/feature-delivery.md#worker-brief). Include the merge
   authority verbatim, the coordinator id, the expected evidence and any
   mandatory PR-opening release check. Name each skill by the id or path
   that [worker skills](#worker-skills) found for the worker's account.
4. Use `hsq worker spawn --workspace isolated --baseline parent-head
   --request-id <UUID> --context-file <brief> '<task>'` with any overrides from
   the [worker model policy](#worker-model-policy). Reuse the request id only
   for an exact retry.
5. Record the accepted worker id and register a wait covering every live worker.

Done when the accepted worker and its baseline are recorded and a wait covers
it. A request to a live worker needs an explicit reply when a decision depends
on it. A settled worker needs `hsq worker resume`; a message alone cannot wake it.

## 4. Review and resolve

Read every commit as it lands. Apply
[cleanup review](references/cleanup-review.md) or
[feature review](references/feature-delivery.md#review), plus the cross-issue
contracts from the schedule. Send findings for one commit as one request.
Record the reviewed SHA and the evidence for each acceptance criterion. Before
answering any worker's ready request, run the [release check](references/hot-file-release.md).

If a worker settles before producing the required evidence, collect its latest
result and record the gap. Resume it for repair or assign a replacement with
the preserved work; a partial result does not advance to landing.

When two review rounds in a row each find a new case of one state or lifecycle
mechanism, hold the next round for a state model and a class fix, as
[Class-fix escalation](references/feature-delivery.md#class-fix-escalation)
says, for both work types.

Answer technical questions within the approved scope. Route product decisions
to the owner. A scope change invalidates the affected plan, reviews and
dependent dispatch conditions; pause affected items, update the plan and
recheck them before resuming. Independent work can continue.

Done when every commit is read and all required findings and scope decisions
are resolved at the current head. Green CI alone is not scope acceptance.

## 5. Land and accept

Invoke [land-pr](../land-pr/SKILL.md) with the PR, reviewed head, approved scope,
review evidence, dependencies and recorded merge authority. Follow its blocked
or waiting result; only its observed merge result counts as merged. A new head
returns to step 4 before another landing attempt.

After merge, fast-forward to main. Run or read the item's acceptance checks on
the integrated code; record the SHA, command and result, and cleanup metrics
where applicable. Recheck semantic dependencies and conflicts of remaining
PRs. Request a rebase only when required by a conflict or an invalidated contract.

Done when the merged item passes its acceptance checks on main. If it fails,
block its dependents and send the repair to its worker or a named repair task.
An issue closed by GitHub is not evidence that acceptance passed.

## 6. Release and refill

Once the landing outcome and evidence are saved, settle and collect the worker's
latest revision, preserve its artifacts, then follow
[teardown](references/teardown.md). A failed or abandoned item keeps its patch
and evidence before cleanup, with a named repair or explicit scope decision.
Refill from step 3 when capacity is available. Awaiting-owner PRs keep a durable
wait; do not consume new slots past the controls.

Done when each released worker is destroyed with no remaining resources and
the next eligible item is dispatched, or the queue has no eligible work.

## 7. Close

Check each phase exit against integrated main, including checks that span
several issues and the epic's structural checks from the coordinator prompt
([epic mode](references/epic-mode.md)). On integrated main, `--base origin/main` gives
the range gates (citations, clones, test budget) an empty range: pass
`--base <phase start SHA>`. Report merged PRs, acceptance evidence, cleanup metrics and
explicit exclusions. Required blocked work keeps the campaign incomplete;
route the blocker or scope decision instead of reporting success.

Done when every required item and phase exit is accepted, every exclusion
follows the prompt or admission rule, every worker is collected and destroyed,
and friction is deduplicated
and posted under [the friction inbox rules](../../../docs/sdlc/friction.md#friction-inbox).
Cleanup behavior questions become linked issues. Send the phase report to the
epic planner too. Send the final task report
with `squawk_report` and call `squawk_done`.

## Holds

- **Main CI fails:** hold landing through land-pr. If running as a root task,
  find the repair task with `hsq message tasks` (its title names the issue and
  "repairing main ci") and keep repair with that task (or establish one named
  repair owner if absent). If running as a supervised phase coordinator (workers
  cannot list peers), notify the root planner so it locates or establishes the
  repair owner. Report it and wait. land-pr owns which CI failures block landing.
- **PR check fails:** read its log. A flake needs a tracking issue; retry failed
  jobs once, then return a second failure to the worker or named repair issue.
- **No eligible work:** name the unmet prerequisite, pending decision or owner
  merge and register the matching wait. A dependency cycle returns to planning.
- **Owner pauses:** record state, park workers on their waits and stop Squeal
  with `squeal stop --until-start`. Spawn and land only after the owner resumes.
