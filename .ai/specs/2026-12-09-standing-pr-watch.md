# Standing PR Watch and Pending Finish
Status: done

## Goal

Give Squawk a repo-agnostic, bot-agnostic PR lifecycle primitive that takes any pull request cleanly from open to merged (or deliberate human hand-off), including repositories with merge queues, mixed or changing review apps, rate-limited bots, and reviewers who confirm fixes without resolving threads.

Today `squawk_wait(kind: "pr")` has three structural gaps across any repository:
1. It is one-shot and blind to reviews, review threads, thread replies, and PR comments, pushing agents into ad-hoc `timer` loops and repo-specific bot scripts.
2. `until: "merge_or_blocked"` stalls silently while auto-merge is armed on a `BLOCKED` PR (for example, an unresolved thread or missing approval), and `squawk_done` has no guard against finishing while a PR is still in the merge queue.
3. Open PR waits hold other queued inputs (`holdsConversationInput: true`), retain agent slots/sessions (`keepsSlot: true`), and consume one of four workspace `gh --watch` permits (`CI_WATCHER_LIMIT = 4`), which cannot scale to multi-hour watches.

This specification introduces two cooperating primitives:
- **Standing PR Watch:** an upsertable, chained PR subscription on `squawk_wait(kind: "pr")` that watches standard forge signals (`checks_settled`, `check_failed`, `feedback`, `merge_blocked`, `conflict`, `head_changed`, plus terminal `merged`/`closed`) with zero bot-specific code, slotless polling, two-level GraphQL reads, and an explicit node-ID `seen` acknowledgement cursor.
- **Pending Finish on merge:** a durable `pendingFinish` state on `RunRecord` that keeps a task in `waiting` while its PR merges, auto-completes straight to `done` on `MERGED` via a guarded committed exit (`succeed-merged`) with zero extra LLM turns and atomic silent PR-card clearing, and cancels pending finish to wake the agent on any failure, eviction, conflict, block, close, or late feedback.

Companion specification: [`.ai/specs/2026-12-06-supervisor-cards.md`](2026-12-06-supervisor-cards.md) (Supervisor Cards own human-only gates in **Needs you**; Standing PR Watch owns passive forge supervision under **Holding** on In flight).

## Out of scope

- **Per-bot heuristics in Squawk core:** No hardcoded review-app names, emoji reactions, bot-specific rate-limit strings, or custom repo labels belong in core or `feature:github`. Repo-specific policies (such as when an agent may resolve a bot thread) remain in repo skills or external plugins.
- **Multi-step workflow Pending Finish:** Pending Finish applies only on the final workflow step. Intermediate workflow steps still settle through ordinary `squawk_done`.
- **Re-opening `done` tasks automatically:** `done` remains strictly terminal. No PR event ever transitions a `done` run back to `running`.
- **GitHub Project board or issue-state polling:** Core remains scoped to PR/forge state (project board data was removed in `hearsay-tools/squawk#4980`).
- **SQLite schema version bump:** `RUN_DATABASE_SCHEMA_VERSION` remains `17`; all new state lives in optional JSON fields on `RunRecord`, `PrWaitEntry`, and `RunSummary`.

## Done when

- **Outcome:** An agent can open and update a Standing PR Watch via `squawk_wait(kind: "pr")`, wake across turns on checks, feedback, conflicts, head changes, or merge blocks without losing mid-turn reviews or holding other inputs/slots, and enter Pending Finish via `squawk_done` so a clean merge finishes to `done` (and archives via `archiveWhenDone`) with zero extra turns while any failure/eviction/feedback wakes the agent. `merge_pr` Supervisor Cards and `autoMergePr` support merge-queue repos through optional `enqueuePR` / `enableAutoMerge` forge methods, and the cockpit renders live watch progress and Pending Finish state under **Holding** on In flight.
- **Proof:** `npm run typecheck`, `npm run lint`, Squeal unit/contract/parity/wait-discipline/archive/card suites, structural checks SC1–SC4 on integrated `main`, an offline idle-session-close + parked-wake resume acceptance test, and desktop/mobile light/dark cockpit E2E screenshots all pass in CI.
- **Failure:** Any hardcoded review-bot string in `ci-wait/` or `features/github/ci-wait/` fails SC1; a racing `Stop` overwritten by `succeed-merged` fails SC4; an open standing watch holding peer/parent/card inputs or a `CI_WATCHER_LIMIT` permit fails SC3; a `RUN_DATABASE_SCHEMA_VERSION` change or unguarded archive sweep deleting a Pending Finish worktree fails SC2/SC4.

## Evidence

Verified against `main` at `4e8e2871a100066c19443c03814fdd10feedc945`:

- **Liveness and persistence:** `packages/cezar/src/runs/run-database-version.ts:6` (`RUN_DATABASE_SCHEMA_VERSION = 17`); `packages/cezar/src/runs/run-row.ts:17,85,93` (`isLiveRecord`, JSON `data` encoding); `packages/contract/src/runs.ts:358,636,700` (`parkReason`, `SUMMARY_OPTIONAL_KEYS`).
- **One-shot wait engine and refresh:** `packages/contract/src/waits.ts:86,108,117-132` (`waitPhaseSchema`, strict `prWaitEntrySchema`); `packages/cezar/src/runs/wait-helpers.ts:40` (`waitInputId` = wait id); `packages/cezar/src/workflows/run/wait-engine.ts:123,313` (`refresh`, `resolveWait`).
- **Input holding, slots, and watcher limits:** `packages/cezar/src/ci-wait/pr-wait-kind.ts:49,59,60,62` (`duplicate`, `holdsConversationInput: true`, `chargesWake: false`, `keepsSlot: true`); `packages/cezar/src/workflows/run/input-delivery.ts:883` (`hasPrWait(run)` blocks queued input flush); `packages/cezar/src/workflows/run/wake-admission.ts:206-211,441-455` (`keepsSlot` pool retention); `packages/cezar/src/ci-wait/supervisor.ts:11,140-149,168,232` (`CI_WATCHER_LIMIT = 4`, `queueMerged`, `blockedMerge`).
- **Run exits, finish, and obligations:** `packages/cezar/src/runs/run-exits.ts:185,188-189` (`succeed` debounced/unguarded vs guarded committed `succeed-root`); `packages/cezar/src/workflows/run/run-finish.ts:36,63,98,240` (synchronous `acceptDone`, root-only blocking `executionBlockedByRootFinish`); `packages/cezar/src/workflows/run/turn-settler.ts:59,74-78,215,542` (turn-scoped `doneAccepted`); `packages/cezar/src/core/completion-obligation-registry.ts:23,32,95` (synchronous `evaluate`, `oncePerCycle`); `packages/cezar/src/workflows/run/card-barrier.ts:275,290` (`blocking_card_pending`).
- **Forge seam, GitHub client, and queue/merge paths:** `packages/cezar/src/core/forge-registry.ts:198,208,210` (`branchPushed`, optional `prMergeState` and `mergePR`); `packages/cezar/src/core/forge-pr-wait.ts:30,76` (`ForgeMergeState`, `ForgePrWaitMethods`); `packages/cezar/src/ci-wait/pr-wait-port.ts:132,140` (`prWaitRefusal`); `packages/cezar/src/features/github/github-mutations.ts:157` (direct REST `PUT .../merge`); `packages/cezar/src/features/github/ci-wait/github.ts:15,63,75,303` (`CI_OUTPUT_LIMIT`, inherited `gh` env, `mergedPullRequestObservations`); `packages/cezar/src/features/github/ci-wait/merge-progress.ts:24` (`mergeProgressArgs`); `packages/cezar/src/core/github-request-gate.ts:10,86` (`GITHUB_REQUEST_LIMIT = 4`).
- **Supervisor Cards, auto-clear, and completion actions:** `packages/cezar/src/server/merge-pr-card.ts:689`; `packages/cezar/src/server/completion-actions.ts:76,93,97,173`; `packages/cezar/src/server/card-auto-clear.ts:70,97,175,202,262` (`canReceiveAutoClearNotice`, `applyAutoClearToRun` in shell layer).
- **Attention, Activity, and cockpit status:** `packages/contract/src/attention-constants.ts:44`; `packages/contract/src/attention.ts:109,182,271,288`; `packages/web/src/lib/status-semantics.ts:69,89`.

## Design

### 1. Core primitive: Standing PR Watch (chained one-shot entries)

The wait engine is strictly one-shot: `waitPhaseSchema` transitions `open -> resolved -> delivered` (or `cancelled`), and lifecycle delivery deduplicates using `waitInputId(wait) === wait.id` (`runs/wait-helpers.ts:40`). Mutating a resolved wait back to `open` would violate phase guards and replay deduplication.

Instead, a Standing PR Watch is modeled as a **chain of one-shot `PrWaitEntry` rows sharing a stable `watchId` (UUID)**:
- **Create / upsert:** At most one open standing watch per `(runId, normalizedPrUrl)`. Calling `squawk_wait(kind: "pr", watch: ...)` on the same PR updates the open entry in place via `WaitEngine.refresh` (`wait-engine.ts:123`), preserving `watchId`, cursor state, and counters while changing `wakeOn`, `checks`, or acknowledging `seen`.
- **Delivery and continuation:** When a non-terminal trigger fires (`checks_settled`, `check_failed`, `feedback`, `merge_blocked`, `conflict`, `head_changed`), `resolveWait` commits the current entry as `resolved` (producing its unique lifecycle input `id === entry.id`) **and atomically inserts a successor `open` entry** with a new `id`, the same `watchId`, updated cursors/blocker fingerprint, incremented `watchWakeCount`, and the same `watchExpiresAt` in the same `commitOutcome` write. Zero gap exists between wakes, and all one-shot engine invariants (`lastWaits`, replay dedupe, `LAST_WAITS_LIMIT = 16`) stay intact.
- **Withdrawal and termination:** A chain ends only on terminal PR state (`merged` or `closed`), `squawk_cancel_wait`, `wake_cap` (20 deliveries), `watchExpiresAt` (7 days), fatal forge error, or run Stop/Cancel.
- **No SQLite schema bump:** New optional fields live on strict `prWaitEntrySchema` (`packages/contract/src/waits.ts:117`):
  - `watchId?: string` (UUID; present on standing watches)
  - `wakeOn?: PrWatchTrigger[]`
  - `seenCursor?: PrWatchCursor` (persisted node-ID sets + review states + thread counts/resolution)
  - `blockerFingerprint?: string` (and `blockerFirstSeenAt?: string` for the 2-read debounce)
  - `watchWakeCount?: number`
  - `watchExpiresAt?: string` (ISO UTC, max 7 days from creation)
  - `lastObservedAt?: string`, `lastObservationSummary?: PrWatchSummary` (cached snapshot for synchronous `squawk_done` checks and cockpit progress)

### 2. Trigger model, check scope, and `squawk_wait` upsert surface

Extend `squawk_wait(kind: "pr")` rather than adding a new tool across all six runner adapters (`docs/waits.md`):
- **Standing watch mode:** Pass `watch: { wake_on, checks?: "required" | "all", seen?: string }` (plus `pr`, optional `head_sha`, optional `timeout_seconds` up to 7,200 s for the per-entry park bound). Calling again for the same PR updates `wake_on`/`checks`/`seen`, and `note` when it gives one, in place. The note comes back at every wake of the chain. `squawk_cancel_wait` withdraws the chain.
- **One-shot dependency mode:** Retain `until: "checks" | "merge"` (with `wake_on_conflict`) for external/dependency PRs this task does not own. Remove `until: "merge_or_blocked"` under the no-compatibility promise (replaced by standing watch with `merge_blocked`; mark the S2 PR title `!`).

| Trigger | Wakes when |
| --- | --- |
| `merged`, `closed`, `deadline`, `error` | Always active; `merged` and `closed` end the chain. |
| `checks_settled` | Checks in scope (`required` or `all`) finish on current head (pass, fail, cancel, stuck, `startup_failure` preserving `ForgeRunFailure.url`, or `no_checks`). |
| `check_failed` | A deciding check fails, cancels, sticks, or hits `startup_failure`. Stays asleep on pass. **Suppressed while `isInMergeQueue === true`** so merge-group re-grouping from an earlier PR's failure never causes false wakes. |
| `feedback` | New submitted review, review dismissal, `reviewDecision` change, new review thread, new thread reply, thread resolved/reopened, or new PR conversation comment not in `seenCursor`. Comment edits never wake. |
| `merge_blocked` | Edge-triggered by blocker fingerprint: fires immediately on `RemovedFromMergeQueueEvent` (non-merge; preserving `queueMerged` rapid retries on `reason: MERGED`), `AutoMergeDisabledEvent`, `closed`, `converted_to_draft`, `conflict`, or **any persistent `mergeStateStatus === BLOCKED` across 2 consecutive reads at least 30 s apart** (including missing human approval or unresolved/outdated threads, returning structured counts so the agent wakes to hand off or attach a Supervisor Card). Outside the merge queue, checks explain a `BLOCKED` read first (hearsay-tools/squawk#5274): a running deciding check, or a missing required check while a workflow run is active or within the discovery window, holds the debounce; a failed or cancelled deciding check or a `startup_failure` run fires `mergeBlock.reason: "checks_failed"` at once, unless `check_failed` is armed and owns it. |
| `conflict` | `mergeable === CONFLICTING`. |
| `head_changed` | Remote `headSha` (unadopted) or `baseRefName` changed. An unadopted head fires even when `wake_on` does not arm it. |

Every wake returns the same bounded PR snapshot (`state`, `isDraft`, `headSha`, `baseRefName`, `mergeable`, `mergeStateStatus`, checks summary over the watched checks (a missing required check counts as pending), `reviewDecision`, unresolved/outdated/answered thread counts, new feedback IDs/authors since cursor, queue/auto-merge state, last queue/auto-merge event, `observedAt`, and new `cursor` token).

### 3. Slot, session, polling, and two-level GraphQL budget

- **Non-blocking input (`F1`):** Standing watches set `holdsConversationInput: false` (unlike one-shot `pr` waits at `pr-wait-kind.ts:59`), so peer messages, parent messages, worker results, and Supervisor Card lifecycle notices wake the task immediately without closing the watch.
- **Slotless park (`F2`):** Standing watches use `park-release` (no agent slot held; idle runner session closes after `IDLE_TIMEOUT_MS = 15 min` and resumes cleanly through the existing parked-wake path). Optionally retain `keepsSlot: true` only while `checks_settled` is armed and checks are actively pending.
- **Poll-only watcher (`F3`):** Standing watches never take a `CI_WATCHER_LIMIT = 4` permit and never spawn `gh pr checks --watch`. They run a bounded poll loop through the shared `GithubRequestGate` (`GITHUB_REQUEST_LIMIT = 4`):
  - **Adaptive cadence:** 30 s while checks are pending or the PR is in the merge queue / auto-merge is active; 2–5 min when only `feedback` is armed; backoff automatically when the request gate is rate-limit paused.
  - **Process-wide cap:** At most `16` concurrent standing PR watches per cockpit process (excess watch registrations refuse with a clear capacity code so automations and archive-on-merge are never starved).
- **Two-level GraphQL polling (`F11`):**
  1. **Cheap fingerprint tick:** One GraphQL query reads `state`, `isDraft`, `headRefOid`, `baseRefName`, `mergeable`, `mergeStateStatus`, `isInMergeQueue`, `autoMergeRequest`, latest queue/auto-merge timeline event, `reviewDecision`, `statusCheckRollup` (or checks query when checks triggers are armed), `reviewThreads(first:100){totalCount nodes{id isResolved isOutdated comments(last:1){totalCount nodes{id}}}}`, `reviews(last:50){nodes{id state submittedAt}}`, and `comments(last:50){totalCount nodes{id}}` (paginating only `reviewThreads` when `totalCount > 100`). Including the newest comment ID per thread (`last:1`) and recent conversation comment IDs (`last:50`) keeps query cost to a few points while catching delete-plus-add mutations that preserve `totalCount`.
  2. **Detail delta read (only when fingerprint changes):** Fetch newly added comment/thread/review IDs and author logins (never full bodies — keeping output far under `CI_OUTPUT_LIMIT = 64 KiB`). The agent reads bodies with its own `gh` when woken.

### 4. ID-set feedback cursor, explicit `seen` ack, and safe head adoption

- **No login-based or wall-clock self-echo suppression (`F10`):** Agents and the owner share one `gh` login (and GitHub App installation tokens cannot call `GET /user`), while draft review comments keep pre-submission `createdAt` timestamps until `submittedAt`.
- **Node-ID cursor + explicit `seen` token:**
  - `seenCursor` tracks seen review IDs + state, thread IDs + `(isResolved, isOutdated, commentCount)`, and conversation comment IDs.
  - Every delivery emits a compact `cursor` token representing the exact IDs delivered. Calling `squawk_wait` (update) or `squawk_done` with `seen: <token>` acknowledges those IDs (plus any self-authored replies the agent explicitly includes or acknowledges after writing).
  - Mid-turn arrival (`C2` arriving after waking on `C1`): `C2` is absent from `seenCursor` and stays pending. If the agent already replied after `C2` on that thread (or resolved it), the answered-thread check advances past `C2` silently; otherwise `C2` wakes the agent on park or refuses `squawk_done` with `input_pending`.
- **Safe head adoption (`F14`):** Silently adopt a new remote `headSha` (and reset check tracking for it) only when the PR is not a fork PR and `git merge-base --is-ancestor <remote> HEAD` succeeds in the task worktree (without a worktree, when the push was recorded via `branchPushed`). The PR head ref is not compared with the run's branch: agents push to branches they name themselves. A head that is not adopted always fires `head_changed`, whether or not `wake_on` arms it, and the successor follows that head, so a watch never stays on a head it cannot see. Each adoption writes a run note. Preserve the 60 s propagation-lag grace window (`callerHead`).

### 5. Wake accounting and safety bounds

- **Wake charging (`F12`, Recorded Decision D6):** Make `chargesWake` a function on the PR wait row (matching `process` in `wait-kinds.ts`):
  - **Free (`0` wakes):** First delivery of each trigger kind per `headSha`, plus terminal `merged` and `closed`.
  - **Charged (`1` wake against the 40-wake budget):** Every repeat delivery of the same trigger on the same `headSha`.
- **Burst coalescing:** Hold `feedback` delivery for a 60–120 s quiet window after the newest feedback event so multi-comment bot reviews coalesce into one wake.
- **Hard bounds:** At most `20` deliveries per `watchId` (ending with `wake_cap` + diagnostic) and a `7`-day absolute `watchExpiresAt` across the chain (each chained entry keeps `timeoutSeconds <= 7200` per `supervisor.ts` and `waits.ts`).

### 6. Pending Finish on merge, guarded `succeed-merged` exit, and synchronous `squawk_done` gate

- **Dedicated `pendingFinish` field (`F6`):** Do not reuse root-only `finishRequestedAt` (`run-finish.ts:98`, which blocks execution) or turn-scoped `doneAccepted` (`turn-settler.ts:74`). Add optional `pendingFinish?: { watchId: string; prKey: string; summary?: string; acceptedAt: string; stepId: string }` on `RunRecord` (and optional `pendingFinish?: true` on `RunSummary`, `SUMMARY_OPTIONAL_KEYS`, and `ActivityRun`). Allowed only on the **final workflow step**.
- **Entering Pending Finish:** When the agent calls `squawk_done` with an active standing watch whose last cached observation shows a merge in flight (`isInMergeQueue || autoMergeEnabled`) and no other blocking obligation:
  - At turn end, `turn-settler.ts` parks the run via `park-release` with `pendingFinish` committed (leaving `status: 'waiting'`, worktree kept alive, `archiveWhenDone` not yet triggered, parent `task_wait(for: ["settled"])` still parked).
- **Guarded committed exit `succeed-merged` (`F5`):** Add `succeed-merged` to `RUN_EXITS` (`runs/run-exits.ts`): `durability: 'committed'`, `from: ['waiting']`, `to: 'done'`, `guard: (run) => run.status === 'waiting' && run.pendingFinish?.watchId === watchId`. A racing `Stop` (`cancelled`) cannot be overwritten to `done`.
- **Non-merge exits during Pending Finish:** Any `CLOSED` (unmerged), `merge_blocked`, `check_failed`, `feedback`, `conflict`, `head_changed` (unadopted), draft/base change, fatal forge error, deadline, or human message clears `pendingFinish` and wakes the agent.
- **Synchronous `squawk_done` gate (`F7`):** Both `CompletionObligationDefinition.evaluate` (`core/completion-obligation-registry.ts:32`) and `RunFinish.acceptDone` (`run-finish.ts:63`) are synchronous and must never make network calls:
  - **With an active standing watch:** Read the watch's `lastObservationSummary` (`lastObservedAt`). If a merge is in flight, accept into Pending Finish; if the PR is `OPEN` with no merge in flight, refuse once (`pr_watch_active`) telling the agent to withdraw the watch explicitly for human hand-off or keep waiting.
  - **Without a watch:** Register a synchronous `oncePerCycle` obligation that inspects `run.pullRequests` (`source: 'created'`) against the in-memory `mergedPullRequestObservations` cache. If a created PR is not known merged, refuse once (`pr_unwatched_open`) prompting the agent to register a watch or confirm hand-off.

### 7. Forge queue/auto-merge seam, Supervisor Cards composition, and `autoMergePr`

- **Forge queue/auto-merge seam (`F8`, Recorded Decision D4):** Add optional `enqueuePR?(number, input)` and `enableAutoMerge?(number, input)` to `ForgeProjectClient` (`core/forge-registry.ts`), implemented in `feature:github` via GraphQL `enqueuePullRequest` and `enablePullRequestAutoMerge` with `expectedHeadSha` verification. Update `server/merge-pr-card.ts`, `server/completion-actions.ts`, and `server/pr-merge-helpers.ts` to select `enqueuePR` / `enableAutoMerge` when the base branch requires a merge queue, preserving direct `mergePR` fallback and `unsupported_forge` refusals.
- **Supervisor Cards composition (`F9`, Recorded Decision D8):**
  1. **Blocking cards:** Any open `blocking: true` card already refuses `squawk_done` (`blocking_card_pending`), so Pending Finish cannot start while a blocking card is open.
  2. **Non-blocking `merge_pr` / PR-linked `manual` cards:** An agent can attach a non-blocking `merge_pr` card (`notify: 'while-open'`) while keeping a Standing PR Watch active. Once `enqueuePR`/`enableAutoMerge` lands in S1, clicking **Merge** enqueues/arms the PR and the standing watch tracks it to `MERGED` or eviction.
  3. **Atomic silent PR-card clear on `MERGED`:** Move the pure PR-card clear transform out of `server/card-auto-clear.ts` (shell) into core (`workflows/run/card-helpers.ts`, respecting `lint/layers.json`). When `succeed-merged` commits under `claimFamilies`, it atomically: (a) clears matching open `merge_pr` / PR-linked `manual` cards with `resolvedBy: 'auto-clear'` and **no** `deliveryPending`, (b) marks any moot undelivered PR-card lifecycle notices for that PR key as consumed, (c) cancels the watch chain, (d) retires `pendingFinish` and transitions `waiting -> done`, and (e) evaluates `archiveWhenDone` in the same write. Update `server/card-auto-clear.ts` to skip runs whose `pendingFinish?.prKey` matches the merged PR so the 60 s sweep never wakes a Pending Finish task.
- **`autoMergePr` alignment:** When a task starts with `autoMergePr: true`, session instructions tell the agent to supervise the merge with Standing Watch + Pending Finish. `CompletionActionCoordinator` stays as the post-`done` fallback (reconciling already-merged PRs cleanly at `completion-actions.ts:169`).

### 8. Cockpit presentation, attention rungs, and Activity live progress

- **`RunStatus` unchanged:** Tasks stay in `running`, `waiting`, `review`, `done`, `failed`, or `cancelled`.
- **Attention rungs:** Add `waiting-for-feedback` (`bucket: 'running'`, execution category, webhook state `'waiting-other'`) in `contract/src/attention-constants.ts`, `contract/src/attention.ts`, and `web/src/lib/status-semantics.ts`, deriving the PR rung from the watch's stored `lastObservationSummary` (hearsay-tools/squawk#5288): a watched check pending → `waiting-for-ci`, a merge queue entry, auto-merge or Pending Finish → `waiting-for-merge`, a `feedback`-only wake list → `waiting-for-feedback`, otherwise `monitoring` labelled `Watching PR #N`. A wake that shows an open, non-draft pull request that is not BLOCKED or DIRTY and has no change request, with every watched check passed (or GitHub's `CLEAN` when the wake read no checks), no queue entry and no auto-merge, adds the merge hint to its text, once per head (`seenCursor.mergeHintHeadSha`); a head-change wake (a new head or a retarget) never does. A merge queue entry or auto-merge reads as `waiting-for-merge` before a running check. Preserve blue `Needs review` and amber `Needs you` / Supervisor Cards.
- **Live progress (`CiProgressRegistry`):** Extend `ActivityPrProgress` with optional watch summary fields (checks counts, review decision, unresolved/answered thread counts, queue/auto-merge state, `pendingFinish` flag). Render on the In flight row, task rows, and task-thread header (`Will finish on merge` subtext during Pending Finish; quiet `Watching PR #N` pill while `running`).
- **Operator control:** Add a **Withdraw watch** button on parked PR watches (cancelling `pendingFinish` and the active watch chain via HTTP route so the human takes over manually).

## Campaign plan

Deliver incrementally as **S0 (this spec)** followed by **two sequential phases (four standalone slices)** so every intermediate `main` stays green and usable (`VISION.md` principle 6) with zero hot-file collisions:

| Stage | Slice | Scope summary | Depends on | Hot files |
| --- | --- | --- | --- | --- |
| **S0** | Spec PR | Land `.ai/specs/2026-12-09-standing-pr-watch.md` (`Status: active`) | Owner approval | `.ai/specs/2026-12-09-standing-pr-watch.md` |
| **Phase 1** | **S1** | Optional `enqueuePR`/`enableAutoMerge` on forge seam + `merge_pr` card/`autoMergePr` queue support; optional `readFeedback`/`readLifecycle` two-level GraphQL reads; SC1 guard test | S0 merged | `core/forge-registry.ts`, `core/forge-pr-wait.ts`, `features/github/github-mutations.ts`, `features/github/ci-wait/*`, `server/merge-pr-card.ts`, `server/completion-actions.ts`, `server/pr-merge-helpers.ts` |
| **Phase 1** | **S2** (`!`) | Standing PR Watch chained entries (`watchId`), `holdsConversationInput: false`, slotless `park-release`, poll-only loop, `wake_on` + `seen` ack, ancestor head adoption, wake budget + coalescing + caps, `squawk_wait(kind: "pr")` upsert (`!` removing `merge_or_blocked`), `docs/waits.md`, SC3 tests | S1 merged | `contract/src/waits.ts`, `ci-wait/pr-wait-kind.ts`, `ci-wait/supervisor.ts`, `ci-wait/tool-catalog.ts`, `workflows/run/wait-engine.ts`, `wait-kinds.ts`, `input-delivery.ts`, `wake-admission.ts`, `docs/waits.md` |
| **Phase 2** | **S3** | `pendingFinish` field, guarded committed `succeed-merged` exit, sync cache-only `squawk_done` obligation (`oncePerCycle`), core PR-card silent clear + `card-auto-clear` skip, `waiting-for-feedback` contract rung, `autoMergePr` guidance, SC2 + SC4 tests | S2 merged | `contract/src/runs.ts`, `contract/src/attention*`, `contract/src/waiting-on.ts`, `runs/run-exits.ts`, `workflows/run/run-finish.ts`, `turn-settler.ts`, `card-controller.ts`, `server/card-auto-clear.ts`, `activity/wait.ts` |
| **Phase 2** | **S4** | `CiProgressRegistry` / `ActivityPrProgress` expansion, `Waiting for feedback` UI rung, `Will finish on merge` / `Watching PR #N` indicators, operator Withdraw watch route + button, desktop/mobile light/dark visual E2E | S3 merged | `ci-wait/progress.ts`, `server/runs-routes.ts`, `web/src/lib/status-semantics.ts`, `web/src/routes/working/*`, `web/src/routes/task-thread/*`, `web/e2e/*` |

**Governance & merge authority (Recorded Decision D9):**
- Phase coordinators are granted merge authority on slices that do not hit owner-only paths or breaking `!` gates; the **owner merges** any slice touching `.ai/skills/auto-merge/check.mjs` never-list paths (such as `packages/web/e2e/*.ts` in S4) or breaking `!` changes (S2), and reviews S0.
- Each phase runs in its own coordinator task proposed via a `start_task` Supervisor Card (`.ai/skills/campaign/references/epic-mode.md`), with 1 active worker at a time along the sequential slice chain.
- **Phase 1 exit (after S2 merges):** Integrated `main` passes `npm run typecheck`, `npm run lint`, Squeal unit/parity/wait-discipline suites, SC1–SC3, and an offline idle-close + parked-wake resume acceptance test.
- **Phase 2 exit (after S4 merges):** Integrated `main` passes full typecheck, lint, unit/contract/archive/card suites, SC1–SC4 with zero remaining gaps, and desktop/mobile light/dark cockpit E2E; spec updated to `Status: done`.

## Structural checks

| ID | Invariant | Executable check & landing slice |
| --- | --- | --- |
| **SC1** | Zero hardcoded review-bot names or heuristics in Squawk core or `feature:github` PR waits | Unit guard test scanning `packages/cezar/src/ci-wait/**` and `packages/cezar/src/features/github/ci-wait/**` for bot literals (`coderabbit`, `chatgpt-codex`, `copilot`, `macroscope`). Lands in **S1** (`squeal run tests packages/cezar/src/ci-wait/no-bot-heuristics.test.ts`). |
| **SC2** | Zero SQLite schema bump and backward-compatible load of untouched/pre-watch runs | Existing `run-database-version` and serialization tests verifying `RUN_DATABASE_SCHEMA_VERSION === 17` and zero extra keys on untouched runs. Checked at **every phase exit**. |
| **SC3** | Standing watches never hold conversation input, occupy an agent slot past idle timeout, hold a `CI_WATCHER_LIMIT` permit, or wake unboundedly | Unit/integration suite testing `holdsConversationInput === false`, `park-release` + idle-close resume, poll-only watch without watcher permit, wake charging, 60–120 s coalescing, 20-wake/7-day/16-watch bounds. Lands in **S2**. |
| **SC4** | Racing `Stop` always wins over `succeed-merged`, and no archive/retention sweep deletes an active Pending Finish worktree | Concurrency and archive tests covering `succeed-merged` guard vs `Stop`, atomic silent PR-card clear, `card-auto-clear` skip, `archiveWhenDone`, `archiveFinished`, `archiveOnMerge`, and `run-retention`. Lands in **S3**. |

## Case tables

### Table 1: Run & Standing PR Watch lifecycle transitions

| State / Event | Watch & Run behavior |
| --- | --- |
| Agent opens/updates watch during `running` turn | Upserts open entry keyed by `(runId, prUrl)` via `WaitEngine.refresh`; preserves `watchId` and cursors; applies `seen` ack. |
| Turn ends with open standing watch (not `doneAccepted`) | Parks via `park-release` (no agent slot; idle session closes after 15 min); watch continues polling. |
| Peer/parent/card notice arrives while parked | `holdsConversationInput: false` admits wake immediately; standing watch stays open unchanged. |
| Non-terminal trigger fires (`feedback`, `merge_blocked`, `check_failed`, `checks_settled`, `conflict`, `head_changed`) | Resolves current entry (`id === inputId`) and atomically opens successor entry with same `watchId` and updated cursor/fingerprint/wake count in one `commitOutcome`; clears `pendingFinish` if set; wakes agent (resuming session if idle-closed). |
| `MERGED` arrives while `pendingFinish` is set | Acquires family claim; atomically clears matching PR cards silently (no `deliveryPending`), consumes moot PR-card notices, cancels watch chain, retires `pendingFinish`, applies guarded `succeed-merged` (`waiting -> done`), and evaluates `archiveWhenDone`. Zero LLM turn. |
| `MERGED` arrives without `pendingFinish` | Resolves watch entry (no successor), wakes agent with `merged` snapshot. |
| `CLOSED` (unmerged) arrives during `pendingFinish` | Clears `pendingFinish`, resolves watch (no successor), wakes agent with `closed` snapshot; never marks `done`. |
| Operator **Stop** races with `MERGED` | Whichever acquires family claim first wins; if `Stop` moves run to `cancelled`, `succeed-merged` guard fails and writes nothing. |
| Human message / **Continue** arrives during `pendingFinish` | Clears `pendingFinish` and wakes agent; standing watch stays open. |
| Operator **Withdraw watch** | Cancels active watch chain and clears `pendingFinish` (if set) under family claim; moves run to `waiting` human/review or leaves running. |
| `squawk_done` with watch, PR open & no merge in flight | Synchronous gate reads cached `lastObservationSummary`; refuses once (`pr_watch_active`) asking agent to withdraw watch or keep waiting. |
| `squawk_done` with no watch & unmerged created PR | Synchronous `oncePerCycle` obligation checks `run.pullRequests` against `mergedPullRequestObservations`; refuses once (`pr_unwatched_open`). |
| Server restart | Persisted open entry, `watchId`, `seenCursor`, `blockerFingerprint`, `watchWakeCount`, `watchExpiresAt`, and `pendingFinish` reload from `runs.data` (`isLiveRecord` is already `true`) and resume polling with zero duplicate deliveries. |
| Foreign process owns family | Claimed write fails with `RunWriteRefusedError` and writes nothing. |

### Table 2: Supervisor Cards × Standing PR Watch × Pending Finish

| Open card on run | Interaction with Standing Watch & Pending Finish |
| --- | --- |
| `blocking: true` card (`question`, blocking `manual`) | Refuses `squawk_done` (`blocking_card_pending`); Pending Finish cannot start until all blocking cards close. |
| Non-blocking `merge_pr` card (`notify: 'while-open'`) | Agent keeps standing watch open; operator clicks Merge → `enqueuePR` / `enableAutoMerge` (or `mergePR` on direct repos) runs; standing watch follows PR through queue to `MERGED` or eviction. |
| Non-blocking `merge_pr` or PR-linked `manual` card at `MERGED` (Pending Finish) | Cleared silently inside `succeed-merged` commit (no `deliveryPending`, moot PR-card notices marked consumed), unblocking `archiveWhenDone` immediately; 60 s `card-auto-clear` sweep skips runs whose `pendingFinish?.prKey` matches. |
| Non-blocking non-PR card (for example `start_task` or unlinked `manual`) at `MERGED` | Left open by `succeed-merged`; task transitions to `done`, and existing `hasCardArchiveBlocker` blocks automatic archive sweeps until the operator submits, dismisses, or manually archives. |

### Table 3: Lock, ownership, and crash recovery

| Operation | Claim & commit sequence | Failure / crash recovery |
| --- | --- | --- |
| Watch upsert (`squawk_wait`) | Session gate verifies live generation → `WaitEngine.refresh` or `open` under family claim (`claimFamilies([familyOf(run)])`). | Stale generation or foreign claim refuses without writing. |
| Poll delivery & chain advance | Poll runs read-only outside DB lock → acquire `claimFamilies([familyOf(run)])` → verify entry still `open` → single `commitOutcome` writes `resolved` + lifecycle input (`id === entry.id`) + successor `open` entry (`watchId`). | Crash before commit: next poll re-observes and commits cleanly. Crash after commit: boot recovery delivers persisted `resolved` input once and re-arms successor `open` entry. |
| `MERGED` auto-finish (`succeed-merged`) | Acquire `claimFamilies([familyOf(run)])` → check guard (`status === 'waiting' && pendingFinish?.watchId === id`) → single committed write clears matching PR cards silently, consumes moot PR-card notices, cancels chain, retires `pendingFinish`, sets `done`, stages `archiveWhenDone`. | Crash before commit: boot recovery re-arms watch, re-observes `MERGED`, and commits `succeed-merged`. Crash after commit: `CompletionActionCoordinator` retries `archiveWhenDone` on backoff; 60 s `card-auto-clear` sweep clears any straggler card. |
| `merge_pr` card submit (`enqueuePR` / `enableAutoMerge`) | Follows Supervisor Cards `open -> submitting` (`submitToken` + `effectiveTarget`) lock protocol (`2026-12-06-supervisor-cards.md` Lock & Ownership Table), reconciling `isInMergeQueue || autoMergeEnabled || state === 'MERGED'` on crash recovery. | Double-click returns `409 card_already_submitting`; crash reconciles against live PR state without duplicate mutations. |

## Recorded decisions

Approved by the owner across 2026-12-06 to 2026-12-09 (task `59b01ac8`):

| # | Decision | Accepted choice |
| --- | --- | --- |
| D1 | Watch lifecycle model | Standing PR Watch via chained one-shot entries with stable `watchId`, active until `MERGED`/`CLOSED`, explicit withdrawal, or bounds |
| D2 | `squawk_done` with active merge watch | Pending Finish (`status: 'waiting'`, dedicated `pendingFinish` JSON field, guarded `succeed-merged` exit → `done` with 0 extra turns on `MERGED`; wakes on any failure, block, feedback, or close) |
| D3 | Linked PR without a watch on `squawk_done` | Synchronous cache-only refuse-once obligation (`oncePerCycle`) reading `mergedPullRequestObservations` |
| D4 | Merge-queue & auto-merge forge support | Add optional `enqueuePR` / `enableAutoMerge` to `ForgeProjectClient` so `merge_pr` cards and `autoMergePr` work on queue-protected repos |
| D5 | Armed auto-merge with persistent `BLOCKED` (including missing human review) | Fire `merge_blocked` after 2 consecutive reads (>=30 s apart) on any persistent `BLOCKED` state that checks do not explain, so the agent wakes to hand off or attach a Supervisor Card; running checks hold it, failed checks fire `checks_failed` (hearsay-tools/squawk#5274) |
| D6 | Wake accounting & safety bounds | First delivery per trigger per `headSha` + terminal `merged`/`closed` cost `0`; repeat wakes charge `1` against the 40-wake budget; 60–120 s burst coalescing, 20-delivery cap per watch, 7-day lifetime, 16-watch cockpit cap |
| D7 | Self-echo & mid-turn feedback | Node-ID set cursor + explicit `seen` ack token (no login-based or local-clock suppression); ancestor check for head adoption (no branch-name check); an unadopted head always fires `head_changed` |
| D8 | Supervisor Cards composition | Blocking cards refuse Pending Finish; non-blocking `merge_pr` cards compose with Standing Watch; `succeed-merged` clears matching PR cards silently in the same atomic commit |
| D9 | Campaign merge authority | Coordinator merge where allowed by `.ai/skills/auto-merge/check.mjs`; owner merges S0 spec review, breaking `!` slices (S2), and owner-path / E2E slices (S4) |
