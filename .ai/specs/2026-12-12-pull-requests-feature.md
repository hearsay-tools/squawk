# Pull requests as one bundled feature
Status: active

Issue: hearsay-tools/squawk#5290. Step 5 of the [plugin roadmap](2026-11-18-plugin-core-roadmap.md).

## Decision

The watch that tells an agent to offer a merge and the card that performs
that merge ship together. Neither belongs to the forge that serves the URL.
`features/pull-requests/index.ts` registers the `pr` wait, `merge_pr` card and
active-watch completion obligation through the existing plugin API. The
loader discovers the directory. There is no second registration in boot.

`lint/layers.json` assigns the directory to `feature:pull-requests`. No
production code or shared testkit outside the feature imports it, even for
types. Tests that need the feature register it before sealing the registries.
The feature reads through the forge registry and the project's card services.
It imports no other feature. GitHub supplies one forge, not a card or a wait.
No layer exception or saved format changes.

## Ownership

- **Feature:** one-shot checks and merge waits, standing polling, cursor and
  trigger rules, head adoption, watch capacity, Pending Finish eligibility and
  trigger upgrades, agent guidance, merge readiness and execution, and the
  batch of PRs to check for merged cards. A batch groups open merge cards and
  linked manual cards by PR. It skips submitting cards and the PR reserved by
  Pending Finish. The shared forge reader groups lookups by forge and host.
- **Core:** wait engine, controller, workspace resource pool, activity progress,
  forge contracts, saved waits and PR identities, and atomic finish updates.
  Completion checks run in priority order: blocking cards, then active watches,
  then the other obligations in registration order. This preserves the first
  refusal regardless of plugin load order.
- **Card infrastructure:** registry, barrier, routes, question, manual and
  start-task kinds, bounded sweep loop, family claims, stale-read guards,
  notifications and audit writes. The loop calls the registered batch and
  rechecks `checkOpen` on eligible cards. Two consecutive blocked reads clear
  a card. An unknown read or lookup failure breaks the streak. A confirmed
  merge also clears linked manual cards; a blocked read does not.
- **Outside the move:** draft creation, archive and standalone completion
  actions. Their shared merge guards stay in `server/pr-merge-helpers.ts`.
  The cockpit consumes the same contracts; its views do not move.

## Cases

| Installed features | Result | Proof |
| --- | --- | --- |
| Default bundle | Same tool schema, wake hints, restart and Pending Finish behavior | `wait-kind-registry.test.ts`, `merge-hint.test.ts`, `pending-finish-lifecycle.test.ts`, `pending-finish-sc4.test.ts` |
| Pull requests and only an external forge | Unsupported checks are refused. Operator submission merges the PR and resolves the wait. | `plugin/external-forge-plugin.test.ts` |
| No pull requests | Boot and other tools work. No new PR waits or merge cards are offered or accepted. Saved entries remain readable and cancellable or clearable. No polling, assumed merge or new Pending Finish. | `boot.test.ts`, `absent-pull-requests-feature.test.ts` |
| Merged, blocked, stale or foreign-owned cards | Clear only eligible cards under the family claim. | `server/card-auto-clear.test.ts`, `server/merge-pr-card.test.ts` |

## Size and test selection

At `fdcc03e05` the 14 candidate wait files and three server files totaled
5,629 lines. Eleven wait implementations and the merge card move as files.
With registration, guidance, the completion policy and batch, the new feature
has 16 production files (4,883 lines by `wc -l`, excluding two testkits).

Squeal `status <paths> --json` reported complete selections before the move
and after it (revision 10). These are selected test files, not pass counts.
The rows overlap. The jobs command is an unrelated control.

| Source (basename) | Before | After |
| --- | ---: | ---: |
| `pr-wait-kind.ts` | 800 | 220 |
| `standing-watcher.ts` | 252 | 227 |
| `standing-cursor.ts`, `standing-triggers.ts` (each) | 806 | 227 |
| `supervisor.ts` | 262 | 227 |
| `head-adoption.ts` | 604 | 227 |
| `standing-checks.ts`, `pr-wait-port.ts`, `watch-helpers.ts`, `required-checks.ts` (each) | 252 | 227 |
| `queued-checks.ts` | 256 | 228 |
| `merge-pr-card.ts` | 357 | 161 |
| `pr-watch-obligation.ts` (policy) | 886 | 220 |
| `card-auto-clear.ts` (loop) | 182 | 183 |
| `pr-merge-helpers.ts` | 360 | 193 |
| `progress.ts` | 699 | 715 |
| `resource-pool.ts` | 567 | 567 |
| `resources.ts` | 251 | 251 |
| `features/jobs/command.ts` | 180 | 180 |
