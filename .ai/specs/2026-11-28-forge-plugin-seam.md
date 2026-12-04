# Forge plugin seam and bundled GitHub forge
Status: done

Epic hearsay-tools/squawk#4425. Step 5 (third epic) of
[the plugin core roadmap](2026-11-18-plugin-core-roadmap.md). Builds on
[ADR 0065](../../docs/adr/0065-define-the-core-by-a-layer-map.md),
[ADR 0069](../../docs/adr/0069-adopt-register-then-seal-registries-for-extension-tables.md),
[ADR 0070](../../docs/adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md),
[ADR 0072](../../docs/adr/0072-add-a-launch-slot-and-load-bundled-feature-plugins.md) and the
sibling epic hearsay-tools/squawk#4420 ([spec](2026-11-28-server-slots-and-bundled-automations.md)).
Baseline: `main` at `e1de2a71d`. The owner accepted all eight product decisions on 2026-11-28
(task `31e2c6bc`). Paths are under `packages/cezar/` unless noted.

## Goal

Squawk knows one git forge, GitHub, and reaches it from 21 production files outside
`src/server/forge/`. Teams on self-hosted forges such as Forgejo or Gitea cannot open a pull
request, read its state or comments, or detect its merge through Squawk. This epic puts the
forge behind the plugin API. After it:

- `src/core/forge-registry.ts` is a register-then-seal registry of forge definitions, and
  `SquawkPluginApi.registerForge` adds one. A project's forge is the first definition, in load
  order, whose `matchRemote` accepts the project's remote.
- A forge definition has a small required part (open a PR, read its state, read its comments,
  look up merged PRs, and the URL helpers) and optional methods for everything else. A missing
  optional method answers `{ available: false, reason }`.
- Squawk does autosave and `git push` itself and then calls the forge to create the PR.
- `cezar_wait` with `kind: "pr"` resolves and polls a PR through the matched forge.
- Saved and new PR records accept custom hosts and `/pulls/N` paths. Saved `github.com` records
  read unchanged.
- The GitHub forge lives in `src/features/github/`, registers only through `SquawkPluginApi`,
  and no non-test file outside that folder imports it.
- A plain-JS host plugin in `<config>/plugins/` can add a forge for a custom host.

## Out of scope

- A first-party Forgejo, Gitea or GitLab forge: host plugins in `<config>/plugins/` add them.
- GitHub Enterprise hosts in the bundled GitHub forge: hearsay-tools/squawk#4477 (decision 2).
- Renaming the forge routes' `/api/v1/github/*` URLs and the contract's `github*` names:
  step 6 of the roadmap, with the cockpit views (decision 6).
- Automations GitHub polling, repository cloning and `create-project` on other forges: later
  forge follow-ups. They stay GitHub-only and keep working on `github.com`.
- Moving the GitHub cockpit views into a plugin: step 6 of the roadmap.
- GitLab merge request URLs (`/-/merge_requests/N`) (decision 7).
- A stable plugin API, and npm or git plugin installs (ADR 0070 section 7).
- Full GitHub-tab parity (Projects v2, GraphQL search, PR diffs, merge queues) in the required
  part of the forge definition: optional methods only.

## Done when

- **Outcome:** All six child issues (hearsay-tools/squawk#4471 to hearsay-tools/squawk#4476) are
  closed, this spec is `Status: done`, the `-plan.md` file is deleted, ADR 0074 records the forge
  plugin seam, and the roadmap records the Squeal selection counts before and after.
- **Proof:** `npm run lint` passes `cez/bundled-feature-import` with no baseline and
  `layer-import.baseline.json` holds 70 entries; `hsq plugins` lists `github` as a bundled plugin
  with `forges: github`; a plain-JS host forge fixture in `<config>/plugins/` opens a PR, reads
  its state and comments, archives the task family on merge and resolves a `cezar_wait` merge
  wait on a custom host with `/pulls/N`; the existing GitHub tests pass; a live task on a
  `github.com` project opens a draft PR, waits on its checks and archives on merge.
- **Failure:** a forge registry read before `boot.ts` seals it throws; a PR URL on a host that no
  forge matches is refused with `unsupported_host`; a checks wait on a forge without `readChecks`
  is refused with `unsupported_host`; any non-test import into `src/features/github/` from outside
  it fails lint.

## Decisions

The owner accepted these eight product decisions on 2026-11-28.

1. **A project's forge is the first match in load order.** Each forge definition has a
   synchronous `matchRemote({ host, owner, repo })`. Squawk asks the definitions in registration
   order: the bundled GitHub forge first, then host plugins by folder name. The first match wins.
   No match means the project has no forge, and its PR features hide as they do today without
   `gh`.
2. **The bundled GitHub forge matches `github.com` only**, as today. GitHub Enterprise is
   hearsay-tools/squawk#4477.
3. **The cockpit on a host forge.** The GitHub page, its nav item and the GitHub-only actions
   show only when `project.forge === 'github'`. Today the rule falls back to
   `health.forge.available`. The Draft PR button, PR links (the stored URL), PR state and
   `cezar_wait` work on every forge. Health `forge.kind` and the project's `forge` carry the forge
   id, an open string.
4. **PR wait modes.** `until: "merge"` works on every forge: it polls the required
   `readPullRequest` call at the current poll interval. `until: "checks"` needs the optional
   `readChecks` method, and `until: "merge_or_blocked"` needs the optional `mergeProgress`
   method. A forge without the method refuses the wait at registration with the existing error
   code `unsupported_host` and a message that names the forge and the missing ability.
5. **Merging on a forge without merge methods.** Auto-merge PR and ready-for-review stay blocked
   with the visible reason "forge `<id>` cannot merge pull requests", and the task stays visible
   as with other blockers. Archive-on-merge works on every forge, because the merged-PR lookup is
   required.
6. **The forge routes stay in core, in `src/server/forge-routes.ts`.** They dispatch through
   the matched forge: comments use the required call, and list, search and diff use optional
   methods and answer `available: false` when they are missing. Merge uses the optional
   `mergePR` and answers HTTP 409 with `{ error }` when it is missing. They hold no GitHub
   code, so no forge plugin needs the GitHub feature (owner decision, 2026-11-29,
   hearsay-tools/squawk#4478). Their `/api/v1/github/*` URLs get a forge-neutral name in step 6
   of the roadmap.
7. **PR URL shapes.** Squawk accepts `https://<host>/<owner>/<repo>/pull/N` and
   `https://<host>/<owner>/<repo>/pulls/N`. A PR identity without `host` means `github.com`, so
   no `runs.db` migration runs.
8. **`hsq plugins` shows forges** on a `forges:` line per plugin (`forges: github`), and
   `--json` adds `contributions.forges`.

## The forge definition

`registerForge(definition)` takes one object. The plugin kit (`@hearsay-tools/squawk/plugin`)
exports its types. The names below are the contract between the slices; a slice may refine a
signature, and it records the change here.

A registered definition is one object for the whole process, and one cockpit serves many
projects. So the definition has two levels. A method whose input names its repository (a PR
identity carries `host`, `owner` and `repo`) sits on the definition. A method that acts on one
project's repository sits on a project client that `open({ repoRoot, remote })` returns. This
replaces today's `createGithubDriver(repoRoot, repoRef)`, which binds each driver to one
repository. PR waits use the definition level, because a wait may name a PR of any repository.

**Required on the definition:**

| Member | What it does | Today's GitHub code |
| --- | --- | --- |
| `id`, `label` | Forge id (`github`) and display name | `ForgeDriver.kind` |
| `matchRemote({ host, owner, repo })` | `true` when this forge serves the remote (decision 1) | `FORGE_HOSTS` |
| `parsePullRequestUrl(url)` | `{ host, owner, repo, number }` or `null` | `githubIdentity`, `PR_URL_RE` |
| `pullRequestUrl(identity)` | The PR's web URL | URL builders in `runs/` |
| `readPullRequest(identity)` | State (`open`, `closed`, `merged`), head SHA and ref, base ref, merge time | `prStatus`, PR wait `readMetadata` |
| `mergedPullRequests(identities, signal)` | Merged PRs among the identities, in batches | `mergedPullRequests` |
| `open({ repoRoot, remote })` | The project client below | `createGithubDriver` |

**Required on the project client:**

| Member | What it does | Today's GitHub code |
| --- | --- | --- |
| `detect()` | Availability: `{ available, reason? }`, never throws | `detect`, `detectCached` |
| `webUrl(kind, ref)` | Web URL of the repo, an issue, a PR, a branch or a commit | `viewUrl`, `forgeWebRoot` |
| `createPullRequest({ branch, base?, title, body, draft })` | Creates the PR after Squawk pushed the branch; `{ ok: true, url }` or `{ ok: false, error }`, never throws | `gh pr create` in `draft-pr.ts` |
| `pullRequestComments(number, { refresh? })` | Comments and reviews of a PR in this repository | `comments('pr', …)` |

S1 moved `pullRequestComments` from the definition to the project client. Its only caller, the
comments route, is project-scoped, and GitHub's comments code reads the repository from the
project's checkout, so a definition-level call had no repository to read.

S1 types only the required members. The slice that first calls an optional member (S3 for the
project client, S4 for the PR wait methods) adds its type to `core/forge-registry.ts`.

S3 typed the optional project-client members it calls (`ForgeProjectClientOptional` in
`core/forge-registry.ts`) and refined three of them:

- `issueComments(number, { refresh? })` holds issue comments. PR comments stay the required
  `pullRequestComments`, so today's `comments(kind, …)` is split in two.
- `detectCached()` is the health route's availability read that starts no process. Without it,
  health reports `forge: { kind }` with no `available`.
- `branchPullRequests(heads)` is the branch ref status of `server/repo-branch-forge.ts`: every
  PR whose head is one of the branches.

S3 also added `ForgeRateLimitedError` (forge-neutral; the GitHub gate's error extends it) and
`forgeForPullRequest` / `pullRequestWebUrl` for PR URLs. These two read an unsealed registry
as empty instead of throwing, because the run store builds PR URLs in cold commands that never
seal the forges.

S5 moved the GitHub code into `features/github/` and made the three names `server/github-routes.ts`
read from it forge-neutral: a `prDiff` throws `ForgePrNotFoundError` (`core/forge-registry.ts`,
exported by the plugin kit) for a PR the forge does not have, and the route answers 404; the
contract's `CHECKS_MAX` caps a checks request, as `REFERENCE_STATUS_MAX` caps a ref-status
request. The GitHub part of the branch ref status is `features/github/github-branch-forge.ts`;
`server/repo-branch-forge.ts` keeps the forge-neutral `projectBranchForge`.

**Optional on the definition:** the PR wait methods (`ForgePrWaitMethods` in
`core/forge-pr-wait.ts`). Each takes the wait's PR identity (`CiPrIdentity`: canonical URL,
`owner/repo`, number and watched head) and an abort signal:

| Member | What it does | Without it |
| --- | --- | --- |
| `resolvePullRequest(url)` | Canonical identity and head at registration | `parsePullRequestUrl`, then `readPullRequest` for the head |
| `readMergeState(pr)` | The merge wait read, with mergeability and merge commit | `readPullRequest`; no mergeability, so no `conflicting` wake |
| `readChecks(pr)` | The PR head and the checks of the watched head | `until: "checks"` is refused |
| `watchChecks(pr)` | Resolves when the checks may have changed | The wait reads the checks every 30 s |
| `workflowRuns(pr)` | Workflow runs of the head: still running, failed | None runs and none failed |
| `mergeProgress(pr)` | Merge state with queue and auto-merge state | `until: "merge_or_blocked"` is refused |
| `requiredContexts(pr)` | Check names the base branch requires, before they run (hearsay-tools/squawk#4736) | The base branch requires no check |

S4 added `resolvePullRequest` and `readMergeState` to the four methods this spec first named, so
`github.com` waits keep their `gh` calls, canonical URL and error codes. GitHub supplies all six
from `GithubCiClient`. The watcher reads a forge through a `PrWaitPort`
(`ci-wait/pr-wait-port.ts`), which fills the defaults above. A forge method that throws
`PrWaitError` (`core/forge-pr-wait.ts`; GitHub's `CiGithubError` extends it) chooses the wait
error code; any other error is a transient `command_failed` that names the forge.

**Optional on the project client:** every other `ForgeDriver` member today (`list`,
`projects`, `item`, `listIssues`, `listPRs`, `searchItems`, `viewItem`, `commentCounts`,
`checks`, `refStatus`, `cachedRefStatuses`, `branchPushed`, `prDiff`, `discoverRepository`,
`resolveRepository`, `prMergeState`, `readyPR`, `mergePR`), and the branch ref status of
`server/repo-branch-forge.ts`.

**PR state without `refStatus`.** The cockpit reads task PR state from `GET /github/ref-status`
(`server/github-routes.ts:141`), which calls `refStatus`. For a project client without
`refStatus`, the route builds each PR's status from the definition's required
`readPullRequest`, at most `GH_REF_STATUS_MAX` PRs per request, with the same cache as today.
Issue statuses then answer unknown. So decision 3's PR state works on every forge.

**URLs of a PR on another host.** A PR identity's URL comes from the forge that matches the
identity's own host, not the project's forge, because a task can record a PR of another
repository. A PR identity whose host no forge matches keeps its stored URL; an identity
without stored URL or host uses today's `github.com` form. This covers the URL builders in
`runs/event-log.ts`, `runs/record-write-rules.ts` and the archive blocker link in
`runs/run-archive.ts:180`.

Squawk keeps autosave, `git push`, the PR title and the PR body. Dry run (`HSQ_DRY_RUN=1`)
formats its fake URL with the forge's `pullRequestUrl`.

## Evidence

Measured on `main` at `e1de2a71d` (2026-11-28):

- `src/server/forge/`: 4,705 non-test lines. `ForgeDriver` (`types.ts:228-273`) has 26 members,
  6 of them optional. `resolveForgeRoot` (`index.ts:80`) always builds the GitHub driver;
  `resolveForge` (`index.ts:84`) builds it only for `github.com`.
- 21 production files outside `src/server/forge/` import it: 12 in `src/server/`,
  `project-commands.ts`, `workspace/projects.ts` (core, in the baseline), `ci-wait/github.ts`,
  `ci-wait/supervisor.ts`, and five files in `automations/`. `lint/owner-policies.ts:259` also
  names `server/forge/github*.ts` in a path glob.
- `ci-wait/github.ts` refuses any host other than `github.com` (lines 250 and 282) and calls
  `gh` directly; `ci-wait/merge-progress.ts` passes `--hostname github.com`.
- PR URLs: `packages/contract/src/runs.ts:167` accepts `github.com` only; `ci-wait.ts:9` accepts
  any host with `/pull/N` only; `runs/pull-requests.ts:88` (`githubIdentity`) requires
  `github.com`; `ArchivePullRequestIdentity` has no host; `pullRequestKey` is `owner/repo#n`.
  Builders in `runs/event-log.ts:111`, `runs/record-write-rules.ts:160` and
  `runs/run-archive.ts:180` write `https://github.com/...`.
- `src/lint/layer-import.baseline.json`: 76 entries, 6 of them `feature:forge`:
  `workspace/projects.ts -> server/forge/index.ts`, three `workflows/run.ts` entries
  (`ci-wait/progress.ts`, `resource-pool.ts`, `supervisor.ts`) and two
  `workflows/run/compose.ts` entries (`resource-pool.ts`, `supervisor.ts`).
- The GitHub request gate (`server/forge/github-request-gate.ts`) is shared by the PR wait,
  automations and archive-on-merge. Automations also imports `parseRemote`,
  `forgeKindOfRemote` and the repo-handle helpers. A bundled feature may not import another
  feature's folder, so these primitives leave `server/forge/` before the GitHub move.
- hearsay-tools/squawk#4420: the route slot (hearsay-tools/squawk#4441), the server hook
  (hearsay-tools/squawk#4442) and the capability slot (hearsay-tools/squawk#4443) are on `main`.
  The automations move (hearsay-tools/squawk#4444, PR hearsay-tools/squawk#4469) is open.
  `ServerPluginContext.resolveProjectForge` returns a port with `kind` and `detect` only.
- Baseline Squeal rule-5 selection counts (`squeal status <path> --json`,
  `.selection.testFiles`, at `e1de2a71d`):
  - `src/server/forge/index.ts`: **391** test files
  - `src/server/forge/github.ts`: **404**
  - `src/server/forge/types.ts`: **119**
  - `src/ci-wait/supervisor.ts`: **213**
  - `src/ci-wait/github.ts`: **468**
  - `src/ci-wait/pr-wait-kind.ts`: **711**
  - `src/runs/pull-requests.ts`: **907**
  - `src/merge-observations.ts`: **468**
  - `src/server/github-routes.ts`: **256**

## Case tables

No run state, run exit trigger, hold or resume transition, cross-run relationship, `ToolGrant`
mapping, worktree write or detached process changes. No lock or lease changes: the request
gate keeps its permits and pause rule. The tables pin registry, saved-data, PR and wait cases.

### Registry and matching cases

| Case | Path / trigger | Behavior at shipped defaults |
| --- | --- | --- |
| Default install, `github.com` remote | `forgeForRemote` | GitHub forge; health, project list and every PR feature unchanged |
| Remote in SSH form `git@github.com:o/r.git` | `parseRemote` | Same match as the HTTPS form |
| HTTPS remote with a port, such as `https://git.example.com:3000/o/r` | `parseRemote` | Host keeps its port; a forge matches on it as it chooses. A default port (`:443`, `:80`) and an SSH or git port are dropped |
| Unborn HEAD (no commit yet) with a `github.com` remote | `resolveProjectForge`, project list | GitHub forge: the remote is read on its own when `getRepoInfo` answers null |
| No remote, or a remote that does not parse | `forgeForRemote` | No forge; PR features hide, as today without `gh` |
| Remote that no forge matches | `forgeForRemote` | No forge; same as above |
| Two forges match one remote | `forgeForRemote` | The first in load order (bundled before host, host by folder name) |
| `matchRemote` throws | `forgeForRemote` | One warning naming the forge; counts as no match; the next forge is asked |
| `gh` missing or signed out | GitHub `detect()` | GitHub still matches; `available: false` with today's reason |
| Read before the seal | any registry read | Throws the unsealed error that names `boot.ts` |
| PR URL built before the seal (cold commands never seal forges) | `forgeForPullRequest`, `pullRequestWebUrl` | Reads the registry as empty, never throws: the stored URL, else the `github.com` form for a `github.com` identity |
| Duplicate forge id, or a required member missing | `registerForge` during setup | Refused; the plugin's whole staging is dropped; `hsq plugins` lists it under Skipped |
| Broken host forge plugin | loader | Skipped and reported; its remotes get no forge |
| `features/github/` absent (S5 on) | `bootRuntime({ bundledFeaturesDir })` | Boot succeeds; `github.com` projects have no forge; PR features hide; tasks complete |

### Saved data and PR identity cases

| Case | Record or input | Behavior |
| --- | --- | --- |
| Saved `github.com` record written before this epic | `runs.data` JSON, identity without `host` | Reads unchanged; identity `host` is `github.com`; key text unchanged |
| New `github.com` PR | `https://github.com/o/r/pull/7` | Same record and key as today |
| Custom host with `/pulls/N` | `https://git.example.com/o/r/pulls/7` | Validates; identity `{ host: 'git.example.com', owner: 'o', repo: 'r', number: 7 }` |
| Same owner, repo and number on two hosts | two identities | Different keys |
| GitLab merge request URL | `https://gitlab.example.com/o/r/-/merge_requests/7` | Refused by the contract (decision 7) |
| URL number differs from the record's `number` | `runPullRequestSchema` refine | Refused, as today |
| Custom host with a non-default port | `https://git.example.com:3000/o/r/pulls/7` | Validates; identity `host` is `git.example.com:3000`; the key carries the port |
| Explicit default port, or `github.com` with any port | `https://git.example.com:443/o/r/pulls/7`, `https://github.com:8443/o/r/pull/7` | Refused |
| Owner with a dot in a PR wait URL | `cezar_wait` with `https://git.example.com/o.x/r/pulls/7` | Refused by `ciPrUrlSchema`, as today; S4 kept the rule, and the forge's `parsePullRequestUrl` refuses beyond it. The run record accepts it |

### Draft PR cases

| Case | Behavior |
| --- | --- |
| No worktree or no branch | Today's error; the forge is not called |
| Autosave refused or failed | Today's error; no push, no forge call |
| Dry run | No push; the fake URL comes from the forge's `pullRequestUrl` |
| `git push` fails | Today's push error; the forge is not called |
| Forge returns `{ ok: false, error }` | The error reaches the cockpit; the run records no PR |
| Forge returns a URL that its `parsePullRequestUrl` rejects | Error "forge returned no PR URL"; the run records no PR |
| Project has no forge | Today's `available: false` shape for a project without `gh` |

### PR wait cases

| Case | Behavior |
| --- | --- |
| `github.com` PR, any `until` | Unchanged: native `--watch`, GraphQL checks, merge progress, request gate |
| Host that no forge matches | Refused at registration: `unsupported_host` |
| `until: "merge"` on a host forge | Polls `readPullRequest`; resolves `merged` or `closed`; deadline as today |
| `until: "checks"` on a forge without `readChecks` | Refused at registration: `unsupported_host`, message names the forge and "checks" |
| `until: "merge_or_blocked"` on a forge without `mergeProgress` | Refused at registration: `unsupported_host`, message names the forge and "merge progress" |
| Stored wait after a restart | The URL finds its forge again and the wait arms again |
| Stored wait whose forge plugin is gone after a restart | Ends with `error` (`unsupported_host`) when it is armed again |
| Stored checks or `merge_or_blocked` wait whose forge lost the method | Ends with `error` (`unsupported_host`) when it is armed again |
| `until: "checks"` on a forge with `readChecks` only | Reads the checks every 30 s; no workflow runs decide the outcome |
| A forge method throws a plain error while the wait polls | Transient `command_failed`: retries after 1, 5 and 15 s, then every 30 s, inside the deadline; the deadline result names the last failure and the forge |
| A forge method throws a plain error at registration | Refused with `command_failed`; the message names the forge |
| A forge throws `ForgeRateLimitedError` | Transient, as a plain error |
| A forge throws `PrWaitError` | Keeps its code and its transient flag |

### Archive-on-merge, completion and PR state cases

| Case | Behavior |
| --- | --- |
| Family PRs on one forge | One `mergedPullRequests` batch per host, as today for `github.com` |
| A family PR on a host with no forge | The family stays visible with today's missing-evidence reason |
| Forge reports a rate limit | Pause; no failure backoff, as the GitHub gate does today |
| Auto-merge PR on a forge without `mergePR` | Blocked: "forge `<id>` cannot merge pull requests"; the task stays visible |
| Task PR state on a forge without `refStatus` | `GET /github/ref-status` builds PR statuses from `readPullRequest`, at most `GH_REF_STATUS_MAX` per request; issue statuses answer unknown |
| Archive blocker for a PR on another host | The link comes from the forge of the PR's host; with no such forge, the stored URL; with neither, the `github.com` form |

## Plan

Six child issues executed after S0 landed on `main`:

| Slice | Issue | Scope | Baseline | Depends on |
| --- | --- | --- | --- | --- |
| S0 | hearsay-tools/squawk#4425 | This spec, the plan, child issues and follow-ups | 76 | — |
| S1 | hearsay-tools/squawk#4471 | `core/forge-registry.ts`, `registerForge`, `hsq plugins` forges, open forge id in health and projects, `workspace/projects.ts` on the registry | 75 | S0 |
| S2 | hearsay-tools/squawk#4472 | PR URL and identity widening in the contract and `runs/`, host-qualified keys | 75 | S0 |
| S3 | hearsay-tools/squawk#4473 | Draft-PR split, every forge caller on the registry, archive-on-merge per host, merge blocker, cockpit nav rule, shared GitHub primitives out of `server/forge/` | 75 | S1, S2 |
| S4 | hearsay-tools/squawk#4474 | PR waits through the forge, core scheduler, refusals of decision 4 | 70 | S3 |
| S5 | hearsay-tools/squawk#4475 | GitHub into `features/github/`, zero outside imports | 70 | S4, hearsay-tools/squawk#4469 |
| S6 | hearsay-tools/squawk#4476 | Host forge fixture acceptance, live run, ADR 0074, Squeal counts, close-out | 70 | S5 |

## Implementation record

Completed on 2026-11-29 across seven slices:

- **S0 (spec, plan and child issues):** PR hearsay-tools/squawk#4479 (merged at `7a3052996`).
- **S1 (forge registry and `registerForge`, closes hearsay-tools/squawk#4471):** PR
  hearsay-tools/squawk#4482 (merged at `f5eef87c1`).
- **S2 (PR URL and identity widening, closes hearsay-tools/squawk#4472):** PR
  hearsay-tools/squawk#4481 (merged at `c468d9688`).
- **S3 (draft-PR split and dispatch, closes hearsay-tools/squawk#4473):** PR
  hearsay-tools/squawk#4486 (merged at `1158c8641`).
- **S4 (PR waits through the forge, closes hearsay-tools/squawk#4474):** PR
  hearsay-tools/squawk#4494 (merged at `7a518e226`).
- **S5 (GitHub into `features/github/`, closes hearsay-tools/squawk#4475):** PR
  hearsay-tools/squawk#4498. It also added `workflows/absent-github-feature.test.ts`.
- **S6 (acceptance and close-out, closes hearsay-tools/squawk#4476 and
  hearsay-tools/squawk#4425):** the plain-JS forge fixture `plugin/__fixtures__/external-forge/`
  and `plugin/external-forge-plugin.test.ts`,
  [ADR 0074](../../docs/adr/0074-put-the-git-forge-behind-the-plugin-api.md), the docs, the
  Squeal counts and the live run below; deleted the `-plan.md` file.

No slice changed a signature in the forge definition after S5; the refinements are recorded in
§ The forge definition.

### Final Squeal rule-5 selection counts

Measured at `edab9e869` (S5's head `87257f0c9` plus S6) with `squeal status <path> --json`,
`.selection.testFiles`. Every answer had `selection.result: "pass"` and `complete: true` and no
`selection.reason` (Squeal sets a reason only for an answer that is not a pass); the closure
method is "static imports plus declared inputs". Each count includes the 101 browser spec files. The
counts are the same after the restack onto `main` (`8d93adef1`). The baseline
counts were read at `e1de2a71d` with `selection.reason: "not-current"` and without a check of
`selection.complete`, so they may be lower bounds; rule 5 reads an incomplete count from
`selection.complete: false`, not from `selection.reason`.

| Baseline path (`e1de2a71d`) | Baseline | Path now | After |
| --- | --- | --- | --- |
| `src/server/forge/index.ts` | 391 | deleted; its parts are `src/core/forge-registry.ts`, `src/server/project-forge.ts` and `src/features/github/index.ts` | 1,074 / 742 / 708 |
| `src/server/forge/github.ts` | 404 | `src/features/github/github.ts` | 721 |
| `src/server/forge/types.ts` | 119 | `src/features/github/types.ts` | 115 |
| `src/ci-wait/supervisor.ts` | 213 | same | 218 |
| `src/ci-wait/github.ts` | 468 | `src/features/github/ci-wait/github.ts` | 733 |
| `src/ci-wait/pr-wait-kind.ts` | 711 | same | 717 |
| `src/runs/pull-requests.ts` | 907 | same | 910 |
| `src/merge-observations.ts` | 468 | `src/features/github/merge-observations.ts` | 734 |
| `src/server/github-routes.ts` | 256 | same | 261 |

The GitHub code went up, not down. `built-in-forges.testkit.ts` registers the GitHub forge
through `features/github/index.ts`, and since S4 `built-in-wait-kinds.testkit.ts` imports it so
that the shipped wait kinds have the shipped forges. Thirty-nine shared testkits import one of
the two, so a test that seals the shipped wait kinds or builds a run manager now selects the
GitHub forge. The forge-neutral files (`ci-wait/supervisor.ts`, `ci-wait/pr-wait-kind.ts`,
`runs/pull-requests.ts`, `server/github-routes.ts`) changed by at most 6, from new tests.
Seal the wait kinds with an empty forge registry in the shared testkits to lower the GitHub
counts.

### Sanitized live acceptance record (2026-11-29)

- **Setup:** `npm run build` at `edab9e869` (`check:pack ok`, bundled features `automations,
  github, jobs, mcp`). `node packages/cezar/dist/index.js serve` on a loopback port with
  `HSQ_HOME` and `CEZ_HOME` set to the same empty temporary folder, `HSQ_ARCHIVE_ON_MERGE=1`, and
  a temporary clone of hearsay-tools/squawk whose `origin` is the `github.com` repository.
  `GET /api/v1/health` answered `forge.kind: "github"`; the project list had only the clone,
  with `forge: "github"`.
- **Draft PR:** a task on `claude` (`haiku`) changed one line of `docs/areas/cli.md` and stopped at
  the review gate. `POST /api/v1/runs/<id>/pr` answered `201` with
  `https://github.com/hearsay-tools/squawk/pull/4500` and `dryRun: false`: Squawk pushed
  `cez/a2939021`, and the GitHub forge's `createPullRequest` opened a draft PR into `main` with
  that one file. The run settled `done` with the PR URL.
- **Checks wait:** the same task, continued, called `cezar_wait` with `kind: "pr"`,
  `until: "checks"` and `timeout_seconds: 1500`. The answer was `ok: true`, `wait_phase: "open"`,
  summary "CI for hearsay-tools/squawk#4500", head `4c19358a8`. The wait
  resolved 3 min 41 s later with `outcome: "passed"`, 31 checks, `mergeable: "MERGEABLE"`, and
  woke the task, which ended with `cezar_done`.
- **Archive on merge:** a second task declared the already-merged PR hearsay-tools/squawk#4494
  (`CEZ:PR=4494`, recorded as `source: "declared"`) and ended `done`. Within one poll the
  archive-on-merge coordinator archived it: `autoArchive.reason: "pull-requests-merged"`,
  `pullRequests: [{ owner: "hearsay-tools", repo: "squawk", number: 4494, mergedAt:
  "2026-11-29T11:29:38Z" }]`.
- **Cleanup:** PR hearsay-tools/squawk#4500 closed without merging and its branch deleted; the
  temporary home and clone removed.

