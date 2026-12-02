# GitHub integration

[AGENTS.md § Task routing](../../AGENTS.md#task-routing) points here. Read this page before you change or review this area.

## Read first

`packages/cezar/src/features/github/index.ts`, `packages/cezar/src/features/github/github-forge.ts`, `packages/cezar/src/server/project-forge.ts`, `packages/cezar/src/server/draft-pr.ts`

## Rules

Must degrade gracefully: no `gh`, no remote, offline all return `{ available: false, reason }` — never an error. `gh … --json` output is zod-validated at the boundary. `GITHUB_TOKEN` is the fallback when `gh` isn't authenticated. `createDraftPr` never throws; failures map to one-line human errors. `HSQ_DRY_RUN=1` (`CEZ_DRY_RUN` fallback) fakes the PR URL.

## Forge dispatch

[ADR 0074](../adr/0074-put-the-git-forge-behind-the-plugin-api.md) records the forge seam.
Server code reaches a project's forge through `server/project-forge.ts`: the `origin` remote,
the first forge in the registry (`core/forge-registry.ts`) whose `matchRemote` accepts it, and
the project client that the forge's `open` returns. Tests inject `projectForge`
(`server/forge-fixture.testkit.ts` for the fake forge, `features/github/forge-fixture.testkit.ts`
for `githubProjectForge`).

A host plugin in `<config>/plugins/` can add a forge for another host with `registerForge`
([plugins § Outside forges](../plugins.md#outside-forges)). Code outside `features/github/`
must work with a forge that has only the required members:
`plugin/external-forge-plugin.test.ts` drives one through Draft PR, PR state and comments, a
merge wait and archive-on-merge.

The GitHub forge is the bundled feature `features/github/`. Its `index.ts` registers it through
`SquawkPluginApi.registerForge` only, and no non-test file or shared testkit outside the folder
imports it (`cez/bundled-feature-import`). Code outside it uses forge-neutral names:
`ForgePrNotFoundError` and `ForgeRateLimitedError` (`core/forge-registry.ts`), and the
contract's `CHECKS_MAX` and `REFERENCE_STATUS_MAX`. A test that needs a `github.com` project or PR
wait to have the GitHub forge imports `features/github/built-in-forges.testkit.ts`.

- The GitHub read routes answer `{ available: false, reason }` in their own response shape when
  the project has no forge or its forge lacks the optional member. The merge route answers
  HTTP 409 with `{ error }`. PR comments use the required
  `pullRequestComments`.
- A forge without `refStatus` gets PR state from `readPullRequest`
  (`server/forge-pr-states.ts`). Issue statuses stay unknown.
- Draft PR (`server/draft-pr.ts`) saves, pushes, then calls the forge's `createPullRequest`.
  The run records the URL only when the forge's `parsePullRequestUrl` reads it back.
  Before the click, the cockpit's Changes toolbar and review strip read the task project's
  `forge` from `GET /api/v1/projects` (`useProjectForge`). Health's `forge` describes the boot
  project only, so its availability applies to boot-project tasks alone. While the state is
  unknown, Draft PR stays enabled and the server's 409 gives the reason.
- Archive-on-merge asks each PR host's forge, one batch per host
  (`mergedPullRequestsByHost`). A host with no forge keeps its family visible. A
  `ForgeRateLimitedError` pauses the poller without a failure backoff.
- Auto-merge PR on a forge without `prMergeState` and `mergePR` (or without `readyPR` for a
  draft) blocks with "forge `<id>` cannot merge pull requests".
- PR URLs that `runs/` builds come from the forge of the PR's host (`pullRequestWebUrl`).
- Git → All branches rows (`server/repo-branch-forge.ts`): a `cez/*` branch's PR comes from
  `refStatus` and `branchPullRequests`; any other branch's open PR comes from one
  `openPullRequests` listing per full scan, which leaves fork PRs out; the CI status of an
  open or draft PR comes from `checks`. A forge without one of these, or a query that fails,
  leaves the row without that PR or status, never "failing". `/repo/branches/counts` asks
  neither the listing nor `checks`.

## One request gate for the pollers

Three pollers ask GitHub about pull requests: the PR wait (`features/github/ci-wait/github.ts`),
automations (`features/automations/github-poller.ts`) and archive-on-merge
(`lookupMergedPullRequests` in `features/github/github-mutations.ts`). Their `gh` requests go through
one gate, `githubRequestGate` in `core/github-request-gate.ts`. It needs no setting.

- At most `GITHUB_REQUEST_LIMIT` (4) requests run at once across the three pollers. The
  PR wait's long `gh pr checks --watch` takes no permit.
- A rate-limit reply (HTTP 429, or the `rate limit` text of gh's 403) pauses all three
  pollers. The pause is 60 s, doubles for each further rate limit up to 15 min, and goes
  back to 60 s after any other reply. A plain 403 is an access error.
- During a pause, the PR wait waits for its end. Automations and archive-on-merge refuse at
  once and treat it as a pause, not a failure: archive-on-merge sets no blocker and no
  failure backoff.
- Each poller keeps its own interval, retry schedule, owner and storage. The cockpit's own
  forge reads and the other `gh` call sites do not use the gate.

## Task completion controls

Tasks and automation templates have two optional switches. Both default to off.
`hsq task start` and `hsq automation add` accept `--archive-when-done` and
`--auto-merge-pr`. JSON uses `archiveWhenDone` and `autoMergePr` on the task.
Automation edits affect future tasks. Existing tasks keep their choices.

Archive when Done files a task after it reaches Done. Auto-merge PR asks GitHub to
merge only PRs created by that task on its owned branch. It verifies repository,
branch and commit identity. It may mark that PR ready for review. It requires at
least one CI check, every check passing on the current head, and GitHub's review,
permission and branch requirements. It uses a permitted repository merge method
and never overrides rules. Review, Failed and Cancelled do not trigger these actions.

With both switches on, merging comes first. Archiving follows confirmed success.
A task with no PR archives on Done. A referenced PR or unresolved ownership keeps
the task visible with a reason. Turning off Auto-merge PR invalidates pending
merge work. A GitHub mutation already accepted cannot be retracted; filing still
rechecks the task's current choices before it commits.

Completion and its intent share a database transaction. Archive-only completion
can file in that transaction. Merge work uses a durable action ID. It resumes
after restart without an agent session or browser. A merged PR reconciles a lost
merge response without repeating the mutation. Polling visits at most four
projects and four tasks per project per tick. Blocked work backs off to five
minutes. A keyset cursor prevents a blocked task from holding the queue.

### One archive operation

Manual Archive, Archive when Done, and archive after merged PRs use the same
atomic task-family write. They retain worktrees, branch refs, history and live
processes. Process termination, worktree removal and history deletion remain
separate operations with their own safety checks. A leftover QA process does not
prevent filing.

Automatic filing requires settled task work, settled worker execution, valid
ownership, and no unanswered question or permission request. Archive when Done
uses the Done settlement as its trigger. The existing archive-on-merge preference
uses terminal task status and complete repository-qualified PR merge evidence.
Its immutable merge facts include actual merge times. Missing or invalid PRs,
including worker PRs, keep the whole family visible. The task header shows the
reason, a link to the affected task or PR, and a manual Archive action.

Manual Archive is an explicit override of completion, pending-input and merge
prerequisites. It does not answer questions or stop work. It still obeys store
ownership and write fences. Unarchive restores the family and cancels pending
completion actions. Unrelated writes and restart do not file it again. Continue
restores the task; a later Done can trigger its enabled completion controls.
Archive-on-merge also retains its merge fingerprint and manual-restore cutoff,
so an old merge cannot undo a manual restore.

See [merge observations](../sdlc/merge-observations.md) for authoritative evidence
and its consumers.

### Transitions out

| State | Trigger | Who or what fires it | Behavior at shipped defaults |
| --- | --- | --- | --- |
| Queued / Running / Waiting | Existing execution, input and wait transitions | Run manager and scheduler | Unchanged; both controls are off |
| Review | Accept or Continue | User | Existing human review gate; neither action runs |
| Failed / Cancelled | Continue | User | No automatic completion action |
| Done, no action | Continue or enable a completion control | User | Remains visible; controls are off |
| Done, pending action | Verified merge, no-PR completion, or blocker | Background coordinator | Entered only by an explicit opt-in |
| Done, blocked action | Retry, disable, manual Archive, or Continue | Bounded coordinator or user | Opt-in work retries; reason stays visible |
| Done, completed action | Continue, manual Archive, or Unarchive | User | Does not rearm on unrelated writes or restart |
| Archived | Unarchive or Continue | User | No automatic exit; history and work remain recoverable |

## Checks scope in PR waits

A checks wait takes `checks: "required"` (default) or `"all"`
(hearsay-tools/squawk#4392). `required` waits on the rows whose `isRequired`
flag is set for this PR and takes the outcome from them. It ignores other rows,
both check runs and commit statuses, and an active workflow run. A
`startup_failure` still ends it. The result's diagnostic names each row outside
the scope that is not passed or skipped. With no required row, `required` covers
every row and says so in the diagnostic. `all` waits on every row and every
workflow run, as before. A wait stored without the field reads as `all`. The
rule uses GitHub's own flag, never a check name, so it needs no setup in any
repository.

## Queued checks in PR waits

A checks wait wakes with `stuck` when it has observed a check as QUEUED for at
least 15 minutes. Each snapshot keeps its existing GitHub reads. A per-wait
clock uses the check name and link; an absent check or another state resets it.
An already-queued check starts its clock when the wait first sees it. A cockpit
restart starts a new clock. Activity progress and native `gh pr checks --watch`
keep their reads; a timer caps the watch at the oldest observed queued check's
bound, reaps the child, then uses the next snapshot to confirm its current state.
A check that becomes QUEUED only during a native watch starts its clock at the
next snapshot; metadata probes and activity progress do not start it.
In-progress checks never trigger this wake. See
`.ai/specs/2026-11-18-stuck-pr-waits-plan.md` for cases.
