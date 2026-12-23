# Friction intake and handling

`friction` records how an obstacle was discovered. Friction Intake uses Jev to
recommend one category and one handling route. A routing label never grants
blanket approval of new behavior; each task verifies the evidence and scope again.
The reference analysis is in
[the category report](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/analysis/2026-10-19-friction-categories.md).

A finding does not become a `friction` issue when an agent finds it. It goes to
the [friction inbox](#friction-inbox) first. Only the issues the owner approves
from the daily digest carry `friction`, so only those reach the intake and the
handling automations below.

## Friction inbox

### Recording a finding

Write one finding to a file and post it from the repository root:

```sh
node .github/scripts/friction-inbox.cjs post finding.md
```

The command posts the file as a comment on today's inbox issue and prints the
comment URL. The inbox issue is `Friction inbox YYYY-MM-DD` (the UTC date),
labeled `friction-inbox`. The first finding of the day creates it. GitHub's
issue list shows a new issue only after a few seconds, so after it creates the
issue the command reads the list again, for up to about 20 seconds, until the
new issue shows. If it never shows, the command fails and posts nothing: run it
again. When two agents create the issue at the same time, every post goes to
the lowest number and closes each open higher-numbered copy. A closed copy
keeps its findings, because the digest reviews inbox issues in any state.

Use this format. The command refuses a file without a known `Destination`:

```markdown
**Destination:** project | sdlc | squeal
**Type:** Undocumented knowledge | Long path | Architecture deviation | SDLC gap
**Cost:** about 20 min, 3 retries
**What happened:** one line, with its evidence: the command, the run, the review thread.
**Proposed fix:** the concrete change.
**Source:** task 6ce6ae5a, PR hearsay-tools/cezarion#1234
```

`Destination` names where a fix would live: `project` for this repository,
`sdlc` for an `apptension-sdlc` skill, `squeal` for Squeal. Record every
finding, small ones and already-tracked ones too: the digest counts
recurrences and removes duplicates. Keep the project detail, because the digest
removes it before it files outside this repository. Never include a credential
or a configuration value.

### The daily digest

The `Friction — daily digest` schedule (weekdays at 09:00, cockpit time)
reviews every inbox issue dated before today that does not carry
`friction-inbox-reviewed`. On Monday, that is the issues from Friday to Sunday.
The digest groups the findings, and the watch items and act groups that the
previous digest carried forward, by root cause. It checks each group against
`main`, the docs and the trackers, and gives it one verdict:

| Verdict | When |
| --- | --- |
| Act | One run lost more than 30 minutes to it, it gave a wrong result, it occurred in two or more runs, or it holds a `came back` finding whose follow-up fix has not landed |
| Watch | A first occurrence below that bar. The digest carries it forward with its count and first-seen date |
| Drop | Already fixed or tracked, superseded or obsolete, the run doing its job, or a watch item with no new occurrence in 30 days. A group with a `came back` finding is dropped as fixed only once a follow-up pull request fixes it and no work remains |

**Verification.** The digest checks every claim on current `main` before it
groups or files it. It never takes a claim from a report alone:

- A claim that something is or is not on `main` names the verifying command and
  the commit SHA. The digest also lists the merged pull requests since the
  finding date that touch the named files, old and new paths:
  `git log --oneline --since=<finding date> origin/main -- <paths>`. A merged fix
  there makes the group a fix check or a drop, never a filed claim.
- A claim that a test file is or is not selected for a changed path names the
  selector it is about. For Squeal, the digest runs
  `squeal status --wait 60000 --json <path>` and reads `.selection.testFiles`
  only when it reports `"complete": true`. A plain `squeal status` on a dormant
  daemon lists nothing. Squeal's selection is not CI's. CI selects from a branch
  diff, and no command answers for one path on a clean worktree. So the digest
  marks a claim about CI's selection "unverified", and the filed issue asks the
  fix task to run `npm run test:changed -- --plan --ci` on its own branch first.
- A finding that blames a merge-queue removal on a CI failure joins a group only
  after the digest matches the `REMOVED_FROM_MERGE_QUEUE_EVENT` times against the
  failing job of the pull request's current group.
- A fix recipe or command copied from a report that does not show its command
  and output is marked "unverified". A filed issue asks the fix task to probe it
  first.
- An open tracked issue whose acceptance criteria a merged pull request already
  met is listed as "Close? (satisfied by <PR>)". The digest posts no new evidence
  on it and never closes it. The owner decides.
- A claim about code names the function and the constant or label as the code
  defines them, such as
  `reportQueueFlakes` in `.github/scripts/report-queue-flakes.cjs` and
  `CONFIRM_LABEL` in `.github/scripts/queue-flake-reader.cjs`. A prose string, a message text or a
  comment is never cited as the mechanism.
- Every cited GitHub comment resolves:
  `gh api repos/<owner>/<repo>/issues/comments/<id>`, or `.../pulls/comments/<id>`
  for a review comment. A link that returns 404 is dropped or replaced.
- Every repository path named as existing exists: `git ls-files <paths>` in a
  worktree at current `origin/main` lists it. A file that a proposed fix would
  add is marked "to create".
- Every proposed fix passes the repository gates it touches, such as
  `AGENTS.md § Validation` and [`docs/sdlc/ci.md` § Before the PR](ci.md#before-the-pr). For
  example, "push and let CI decide" for a Squeal `unknown` conflicts with
  `npm run prepr`, which fails on a direct test file without a result.

Before it files an issue, the digest runs the comment, path and code checks
again on the drafted body.

**Fix check.** A merged fix is not proof that the problem stopped. The check
takes each issue that a digest filed, that a merged pull request closed in the
last 30 days, and that no digest has marked `came back`. A finding counts
against the fix when it is dated within 14 days after the merge and has the
same root cause, or comes from a mechanism that pull request added. The digest
looks for such findings in the findings it reviews, in the evidence of every
carried-forward Act group and watch item, and in the inbox issues dated in that
window, reviewed ones included. A finding from a cockpit that still ran the
code from before the merge does not count, and the digest says so. The digest
lists each counted finding under the filed issue and marks the fix `came back`.
Otherwise it marks the fix `quiet since <merge date>` and says whether its
14-day window is still open. The window is fixed for each merge, so the check
keeps no state between digests and gives the same answer when it runs again.

For each Act group, the digest names the smallest fix that removes the whole
class, and places any new rule as
[Where a new agent rule goes](#where-a-new-agent-rule-goes) says. Before
ranking, it prunes carried-forward Act groups (dropping fixed, tracked,
superseded, or obsolete groups, merging duplicates, re-scoping partial fixes,
and listing 1-run groups with no recurrence in 14+ days as `Prune candidates`).
It also tracks all active **Owner actions** (items outside the repository, such
as session or project prompts and host-level checks) and lists the `AGENTS.md`
and docs rules that the evidence shows are obsolete or duplicated. Obsolete or
duplicated rules are ranked by the score of their backing Act group (time lost
× recurrence), or by recurrence and age for standalone rules with no backing
Act group.

The digest ranks the Act groups by time lost × recurrence: the minutes all the
group's runs lost, times the number of runs. It recommends at most 5, from the
top of the ranking. The other Act groups carry forward without a decision. The
next digest ranks them again, with its new evidence. A long backlog therefore
never reaches the owner as one list. The next digest reads the watch list and
the carried-forward Act groups from the newest finalized digest comment on any
reviewed issue, closed ones included: one that the digest's own GitHub account
wrote, with the `Decisions` section that the digest adds after the owner
answers. A comment from any other author is ignored. A digest from before the
`Decisions` section counts as finalized when the same account wrote it and its
issue carries `friction-inbox-reviewed`. When it lists a group by letter only,
the next digest reads that group from the earlier digest it names and writes it
in full. The digest labels the newest issue first, because that issue holds its
comment. A digest that nobody answered, or a day without findings that closes
its inbox issue with no digest comment, therefore changes nothing that the next
digest reads.

The digest writes three things:

| Output | What it holds |
| --- | --- |
| A comment on the newest issue it reviewed | The full record. Every group with its verdict, evidence links, fix and destination in full, the recommended groups marked, the carried-forward Act groups, the pruning actions (drops, merges, re-scopes and prune candidates), all active Owner actions, the ranked obsolete or duplicated rules, the whole watch list and each fix check result. It stands alone: it never says "unchanged" or points to an earlier digest instead of the content |
| An HTML report, published with `hsq artifact publish` | One card per recommended group, in rank order: title, cost chips (runs, time lost), what happens, the fix, the destination, and the evidence links folded. Visible sections show all active Owner actions and the top 5 obsolete or duplicated rules. Everything else (carried-forward Act groups, drops and pruning actions including prune candidates, the watch list and remaining obsolete or duplicated rules) is folded at the bottom. The report uses no scripts and no external resources |
| A comment on each tracked issue that its evidence is new to | The new evidence links. The digest posts these without asking. An issue listed as "Close? (satisfied by <PR>)" gets none |

Then it asks the owner through `squawk_ask`. The card context lists the
recommended groups as a short list, summarizes pruning drops/merges and
`Prune candidates`, lists all active **Owner actions** (short one-line
summaries), lists the **top 5 obsolete or duplicated rules** in rank order
(noting the backing Act group or recurrence/age), lists each
`"Close? (satisfied by <PR>)"` issue, and links the report. All recommended
groups are filed by default; the owner can leave some out, and a group left out
carries forward. For the top 5 obsolete or duplicated rules, the owner chooses
which ones to file or fix now; any rule left out carries forward. The digest
files one issue per approved group and per approved obsolete or duplicated rule
not already covered by an approved group (including one backed by a
carried-forward Act group outside the top 5):

| Destination | Repository | Labels |
| --- | --- | --- |
| `project` | `hearsay-tools/squawk`, written to the task template | `friction`, `friction-log` and one `area-*` label |
| `squeal` | `hearsay-tools/squeal`, written to its friction template | `friction` |
| `sdlc` | The `SDLC feedback` binding's repository, with no project detail | `friction-log`, `dev-flow` |

A number that the digest copies from a report into an issue body, such as a count, a
limit or an estimate, is marked as an estimate and links its source report. The other
choice is to measure the number on current `main` before filing, and to name the
command and the commit. A recipe or command that no report or probe shows with its
output is marked "unverified", and the issue asks the fix task to probe it first.

It then adds `friction-inbox-reviewed` to the issues it reviewed and closes
them. The digest never implements a fix. `node .github/scripts/friction-policy.cjs`
emits its definition, with its prompt, after the three handling polls. After
prompt changes land on `main`, refresh the live `Friction — daily digest`
automation definition from `node .github/scripts/friction-policy.cjs` as
[Rollout](#rollout) describes.

Issue Intake skips an issue opened with `friction-inbox`, so it gets no labels
and is never closed as a duplicate of an earlier inbox issue.

| State | Trigger | Who or what fires it | Behavior at shipped defaults |
| --- | --- | --- | --- |
| Collecting (today's issue) | The UTC date changes | The clock | Awaiting review |
| Awaiting review | The digest asks and the owner answers | The digest task and the owner | Reviewed: labeled and closed |
| Awaiting review | The digest task fails or is cancelled | Nothing | Stays; the next digest reviews it |
| Awaiting review | The owner does not answer | Only the owner | The digest task stays parked. The next weekday's digest reviews the same issues and the new ones; whichever digest the owner answers first files, and the other stops when it finds `friction-inbox-reviewed` |
| Awaiting review | The digest automation is paused | Only the owner, by enabling it or running it once | Issues collect; none is lost |
| Reviewed | None | Nothing | Final |

An Act group has its own lifecycle across digests:

| State | Trigger | Who or what fires it | Behavior at shipped defaults |
| --- | --- | --- | --- |
| Carried forward | The next digest runs | The schedule | Ranked again with the new evidence: recommended, carried forward again, or dropped when it is fixed or tracked |
| Recommended | The owner approves it, or answers without leaving it out | The owner | Filed |
| Recommended | The owner leaves it out | The owner | Carried forward |
| Filed | New evidence while the issue is open | The next digest | Stays filed; the evidence becomes a comment on the filed issue |
| Filed | A merged pull request closes the issue | The next digest | Fix check, for 30 days after the merge |
| Fix check | A finding dated within 14 days after the merge has the same root cause, or comes from a mechanism the pull request added | A digest | Came back: the finding's group names the filed issue and the pull request, and the digest ranks it like any Act group. Later digests skip the issue |
| Fix check | 30 days after the merge | Nothing | Final |

## Categories

| Label | Obstacle | Minimum handling |
| --- | --- | --- |
| `friction-knowledge` | Missing instructions or discoverability of established behavior | Automatic |
| `friction-diagnostics` | Missing failure evidence or accurate recovery guidance | Automatic |
| `friction-tests` | Broken fixtures, helpers, synchronization or reproducibility | Automatic |
| `friction-maintainability` | Local duplication, dead code or an existing quality-rule violation | Automatic |
| `friction-regression` | Violation of a named, approved contract | Guarded |
| `friction-capability` | Missing command, integration or user workflow | Design |
| `friction-lifecycle` | New wake, timeout, concurrency, recovery or durability guarantees | Design |
| `friction-semantics` | New identity, ownership, accounting, deduplication or retry meaning | Design |

`friction-unclassified` is the no-match fallback, not a ninth substantive
category. It always requires design investigation. The strongest relevant
boundary wins. An approved lifecycle guarantee that is merely broken belongs
under regression. A documentation change that introduces policy requires design.
Capability changes initially use design even for a potentially bounded read-only
extension; investigation can establish its scope before implementation.

## Jev judgments and policy

The dedicated `.github/workflows/friction-intake.yml` action reads title and body
as untrusted reference data. It submits one Choice (category, including no-match)
and five independent Noul questions in one request: established intended behavior,
policy changes, authority changes, verification changes, and runtime changes.
Code combines them; Jev does not select an executable workflow or use tools.

Jev has no repository context beyond the supplied title and body. The
established-behavior question asks whether the report describes an existing
requirement enforced by code, tests or documentation and a bounded way to restore
or explain it. It does not ask Jev to verify the source or infer project approval.
A filename, citation or assertion that something is a bug is insufficient on its
own. The implementation worker must verify the reported requirement before acting.

The established-behavior, policy-change and verification-change questions each
carry explicit true/false criteria. Explaining an existing command or guard, or
finding the assertions for tests already required, preserves the requirement.
Introducing an obligation, exemption, threshold, permission or behavioral
guarantee changes policy even when delivered as documentation. Changing what must
pass, what may be skipped or which results count as accepted changes verification.
Missing evidence remains uncertain; it does not establish permission to act.

These reports illustrate the intended boundary for calibration:

| Report | Intended handling | Reason |
| --- | --- | --- |
| [hearsay-tools/cezarion#1337](https://github.com/hearsay-tools/cezarion/issues/1337) | Knowledge / automatic | Expose the existing counted-roster guard and command. |
| [hearsay-tools/cezarion#1350](https://github.com/hearsay-tools/cezarion/issues/1350) | Knowledge / automatic | Explain visible-text searches to locate affected, already-required browser tests. |
| [hearsay-tools/cezarion#1336](https://github.com/hearsay-tools/cezarion/issues/1336) | Design | Require duration measurements above a new time threshold. |
| [hearsay-tools/cezarion#1344](https://github.com/hearsay-tools/cezarion/issues/1344) | Design | Choose mock-edit exemptions from required park fixtures. |

These are expected outcomes, not measured Jev accuracy. Request-contract tests
verify that the criteria reach the API; real model evaluations must check the
predictions, including the other reports in the audited batch.

Automatic eligibility requires a selected-category probability of at least 0.8,
an established-behavior probability of at least 0.9, and independently no more
than 0.1 probability of a policy, authority, or verification change. A runtime
change above 0.1 requires guarded handling. Category minimums still apply.
Uncertain evidence, truncated input, or no category match routes to design.
Choice distribution concentration (`confidence`) is retained for audit; it is
not treated as permission. These are conservative starting thresholds, not
measured accuracy. Before enabling implementation routes, evaluate representative
reports, especially policy changes disguised as documentation or test fixes.

The action reuses the existing bounded Jev transport, `TYPESAFE_API_KEY` repository
secret, `ISSUE_INTAKE_JEV_MODEL` repository variable, and default `jev-1.13.0`.
No new secret or required configuration is introduced. Title input is capped at
500 characters and body input at 12,000; original content remains in the snapshot
for freshness checks. Comments are deliberately excluded from model input.
Independent workers read the full current issue and comments before acting.

Each run retains a seven-day classification artifact containing the snapshot,
judgments, probabilities and final route. Read its summary and artifact to inspect
a decision; credentials are never part of either. Invalid answers or service
failures clear the captured managed routing labels rather than authorize work,
even if the body was edited during classification. A different current route is
preserved as a newer decision. Per-issue serialization prevents overlapping
classifier runs from applying out of order.
The action warns and can be rerun after the failure is resolved.

Classification has read-only issue permissions. A separate apply job has issue
write permission without the TypeSafe credential. It re-fetches current state,
rejects stale title/body snapshots, skips PRs, creates missing labels, updates the
color and description of a managed label that differs from `friction-policy.cjs`,
removes obsolete managed labels, and adds the category/handling pair. Unrelated labels
survive. A second freshness check follows label setup. GitHub offers no atomic
conditional label mutation, so the task must still verify current scope.
Ordinary issue intake keeps duplicate detection and general labeling, but receives
no `friction` or `friction-*` choices and its structured applicator refuses those
labels. Reporters and explicit friction-reporting tools set the provenance label;
general intake must not infer it. This also avoids relying on a `GITHUB_TOKEN`
label mutation to trigger another Actions workflow, which GitHub suppresses.

## Triggers and preview

Classification runs on friction issue opening, editing and reopening, and when
`friction` is added. Closing an issue or removing `friction` clears managed labels
without paying for Jev. Category/handling label changes do not invoke Jev again.
Per-issue concurrency queues runs instead of interrupting label application.
Before a paid call, an issue event's title, body, open state and friction provenance
must still match the fetched issue. Superseded events skip Jev, artifact upload and
the label-writing job; the latest eligible event handles the current report.
Manual runs deliberately classify the current issue.

After the workflow lands on the default branch, preview one issue with:

```sh
gh workflow run friction-intake.yml -f issue_number=123 -f dry_run=true
```

Manual runs are admitted only on the repository's current default branch.
Feature-branch and tag dispatches are skipped before classification. Both jobs
check out the admitted event's commit.

Read the Actions summary and artifact. Set `dry_run=false` only to apply the
result. This action does not bulk classify the reference issues. A failed run
needs a rerun; no background retry task is created outside the bounded transport.

## Handling automations

| Handling label | Result |
| --- | --- |
| `friction-auto` | Verify established intent, implement a bounded remedy, verify, open a ready PR |
| `friction-guarded` | Name the approved guarantee, reproduce the violation, prove regression red/green, verify neighboring and boundary-specific guarantees, open a ready PR |
| `friction-design` | Probe the failure live on each named runner and record the result, run `/dev-flow` on its Design Track, prefer a bounded design in chat, ask for approval in the same task, then implement and verify before a ready implementation PR |

All three require an open issue by `wjarka`, `friction`, their own handling label,
no other handling label, exactly one recognized category, and no existing claim,
assignee, implementation PR or other task. Polls use handling-label additions,
a 300-second interval, a seven-day bounded lookback and at most 25 records.
All three opt into `filters.requireCurrentLabels:true`: an open state and label filters are checked
against a fresh GitHub read before reserving a receipt and again before creating
a task. A closed item is skipped; a missing or invalid state cannot authorize work. Historical label events cannot let an obsolete handler consume the
issue task slot. Manual receipt retries use the same launch check. If the final read rejects a
candidate after reservation, the receipt becomes `released`: it remains an audit
record but cannot block the same event or a later event for that issue. Ordinary
launch errors retain their receipt and explicit retry behavior.

| Receipt state | Exit trigger and owner | Behavior at shipped defaults |
| --- | --- | --- |
| `reserved` | Launcher creates a run | `launched`; retains the issue claim |
| `reserved` | Scheduler/retry catches a fresh eligibility rejection | `released`; audit only, no issue or event claim |
| `reserved` | Ordinary exception or startup recovery | `launch-error`; retains the claim |
| `released` | Scheduler observes an eligible event | A new reservation is allowed |
| `launch-error` | Human explicitly retries through the API | Returns to `reserved`; no automatic retry |
| `launched` | Scheduler sees later observations | Remains claimed; no automatic exit |

The default
for other automations is unchanged: historical event labels still match. Preview
counts describe historical matches; execution can skip a superseded route.

Tasks use Codex, one isolated worktree, no generated follow-ups, and human review;
none may merge or enable automation. Automatic and guarded tasks run autonomously.
The design route selects the `dev-flow` skill in an agent step and sets
`autonomous:false`, so its human design-approval gate can ask questions and pause.
Implementation routes can escalate to a design proposal whenever investigation
exposes an unresolved decision.

Design tasks start with a reproduction: a minimal live probe of the reported failure on
each runner the issue names, or on the task's own runner when it names none. The design
records each probe command and its outcome per runner, and the design gate sends back a
design without them. For a failure that is not runtime behaviour, the probe is the
smallest command that shows the current state. A probe never runs a test runner
(`vitest`, `node --test`, `npm test`) by hand; it reads Squeal's verdicts
(`squeal status`, `squeal why`) instead. When the remedy depends on how an
outside service or tool behaves, such as a runner's answer format, a review
app's reply, or a GitHub API event or field, the task probes that behaviour live
too and records it with the failure probe. For flaky-workflow or setup-step
friction issues, measure `run_attempt > 1` attempt-1 failure rates or failed
steps in a date window with `node .github/scripts/count-test-ci-failures.cjs --reruns`
or `--step <regex>` (see
[Investigating a CI or load failure](ci.md#investigating-a-ci-or-load-failure)).

The design names the repository or tool that owns each cause: this repository,
`hearsay-tools/squeal`, the SDLC repository, a runner CLI or GitHub. Only causes
this repository owns are in scope. The task posts each cause that
`hearsay-tools/squeal` or the SDLC repository owns to the
[friction inbox](#friction-inbox) with destination `squeal` or `sdlc`. It lists
each cause that GitHub or a runner CLI owns as an Owner action in the design. It
designs no in-repo workaround for any of them.
Design tasks explicitly select `/dev-flow`'s **Design Track**, even when a Direct
or Micro track might otherwise apply. Prefer a bounded design in chat when the
investigated remedy is small and clear: state the probe record, behavior, scope, files, acceptance
criteria and verification, then request explicit human approval through
`squawk_ask`. The card context opens with a short plain-English table of current
behaviour vs the reported failure, before the probe record and the options. Architectural changes follow the skill's spec-and-plan path, with
working files left untracked. Neither path opens a design-only or plan-only PR,
commits planning files, or posts a standalone Plan handoff to the issue. A missing
`dev-flow` skill is a blocker, not permission to substitute a documentation PR.

The design records current load-bearing guarantees, alternatives and trade-offs,
defaults, cost/authority boundaries, saved data, acceptance criteria
and verification. Run-state changes include a **Transitions out** table covering
failure and no-session recovery. Automatic launch and labels never grant design
approval. The task pauses for questions and explicit approval before product
implementation; after approval, **Continue the same task** through `/dev-flow`'s
implementation, verification and ready implementation PR. The approved design
stays in the session, with the handoff maintained for resumption. Recheck
eligibility on Continue while recognizing the same task's own assignment and
claim; competing work still blocks it. Relabeling is not a new-stage handoff:
Squawk's existing issue deduplication can block a second task for that issue.

The Jev action itself creates no Squawk task, leaving issue deduplication available
for its selected handler. Edits or reclassifications do not launch replacement
work for an issue that already has a task.

## Where a new agent rule goes

A friction fix often adds a rule that agents must follow. First ask whether code, a
test or a script can make the rule unnecessary. If so, file that change, and write
the rule only until it lands, citing the issue that removes it.
Put `<!-- until: <owner>/<repo>#<n> -->` on its own line beside the rule or
at the end of the rule's line. Only a marker that ends its line counts, so prose
can name a marker in a code span. The weekly workaround-expiry workflow scans
tracked Markdown files and reports markers whose issue is closed, including
issues in other repositories. Unreadable issues appear in the log and cleanup
issue alongside expired markers; the run exits non-zero after publishing them.
It opens or updates one cleanup issue
by exact title. With no expired markers, it leaves any existing issue unchanged.

`AGENTS.md` loads on every agent turn, so put the rule in the narrowest document that
the tasks it governs already read:

| The rule governs | Put it in |
| --- | --- |
| Code architecture or conventions | Executable lint (`packages/cezar/src/lint/`), type, or test |
| Runners, event protocol, parity | `AGENT_PROTOCOL.md` |
| Delivery, PR landing, campaigns, code quality | `.ai/skills/{auto-merge,land-pr,campaign,check-code-quality}/SKILL.md` |
| Product scope and boundaries | `VISION.md` or `docs/adr/` |
| Tests, Squeal, CI | `AGENTS.md § Validation`, `docs/sdlc/ci.md`, or `docs/sdlc/main-ci-repair.md` |
| Spec template | `.ai/specs/TEMPLATE.md` |
| Work every task does | `AGENTS.md` (and keep within `.github/agents-md.baseline.json`) |

When placing a rule in a document outside `AGENTS.md`, ensure `AGENTS.md` carries a short routing pointer to that document if tasks that only read `AGENTS.md` would otherwise miss it.

## Rollout

The previous Friction automation is disabled. Replacements are created **paused**,
with `includeExisting:false`. They need the classifier workflow merged, a cockpit build with
`requireCurrentLabels` support running, and paused previews reviewed before a
separate explicit enablement. Older builds preserve this additive filter in
storage but do not enforce it; keep the replacements paused until upgraded. Default enablement
starts a current-time baseline, so earlier label additions do not replay.
The paused state is intentional; no existing backlog is launched by this change.

`.github/scripts/friction-policy.cjs` owns labels, routing rules and the three
prompts. Running `node .github/scripts/friction-policy.cjs` emits the definitions
for review. Create each with `hsq automation create --file <definition.json>`
without `--enable`, then use `hsq automation check <id>` without `--execute`.
Compare existing definitions before updating them; do not create duplicate polls.
When updating an existing design poll, remove its `task.workflow` key (the CLI
accepts `null` to remove a task key), set its `task.steps` to the `dev-flow` agent
step, and set `task.autonomous:false`. Preview the updated filter without
`--execute`; preserve its existing enablement and backlog settings.

The same command emits the daily digest last. Create it paused too, and enable
it only after the [friction inbox](#friction-inbox) section is on `main`: its
prompt reads that section there.
