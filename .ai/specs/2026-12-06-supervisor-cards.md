# Supervisor Cards
Status: done

## Goal

Unify blocking questions (`squawk_ask`), non-blocking human action reminders (task `2b2d1620`), and operator-executed proposals (task `77437e70`, such as starting a fresh top-level task or merging a never-list PR) into one core primitive: a **Supervisor Card**.

Today Squawk only models one-shot blocking waits (`squawk_ask`, `squawk_wait`) and terminal `done`. Tasks cannot leave a non-blocking action in **Needs you** across turns or after `done`, and cannot propose an operator-only action (such as launching a top-level task under ADR 0078) without requesting broader agent privileges.

Supervisor Cards solve both with one controller and a pluggable kind registry:
- The **controller** owns storage, `blocking`, `notify`, **Needs you** surfacing, lifecycle notice delivery, and the operator security gate.
- Each registered **kind** (`question`, `manual`, `start_task`, `merge_pr`, `review_threads`, or a plugin kind) owns its declarative field schema, `authority` (`supervisor` vs `operator`), and submit handler.
- Agents only **propose**; the supervisor or human operator **acts**. No task gains operator privileges.

## Out of scope

- **Standing PR Watch and Pending Finish** (task `59b01ac8`): watches external forge lifecycles passively under **Holding** on In flight; tracked in its own spec. Supervisor Cards compose with it when a PR hits a human-only gate.
- **Custom sandboxed iframe UIs (MCP Apps runtime):** deferred to a later slice after the declarative field schema ships. Any future custom UI may only populate and submit values for a registered card kind; it never runs actions directly (`VISION.md` Out of scope: no untrusted UI code in the cockpit page).
- **Rewriting `squawk_ask` internals in Slice 1:** `squawk_ask` stayed on its `HumanWaitEntry` and `ask.requested` path in Slice 1. Since hearsay-tools/squawk#5226 it opens an ordinary `question` card (`.ai/specs/2026-12-10-questions-as-cards.md`).
- **GitHub issue closure polling:** auto-clear in Slice 3 reuses only the existing batched merged-PR lookup (`mergedPullRequestsByHost` in `archive-on-merge.ts`), never a new issue poller.
- **New webhook trigger settings:** v1 routes card notifications through the existing `needs-you` webhook trigger.

## Done when

- **Outcome:** An agent can attach up to 5 open cards (`manual`, `start_task`, `merge_pr`, and in Slice 4 `question`) to its task; unarchived root cards render in one ordered **Needs you** stack (in sidebar, Tasks, task thread, and Activity) preserving the task's real execution dot (`running`, `waiting`, `done`), execute under the declared `authority`, and deliver outcomes according to `blocking` and `notify`.
- **Proof:** Contract, run-store, actor-policy, workflow, attention/lifecycle, and browser E2E tests pass (`npm run typecheck`, `npm run lint`, Squeal suites, and cockpit screenshots verifying desktop and mobile card stacks in light and dark mode).
- **Failure:** A task actor attempting `POST /runs/:id/cards/:cardId/submit` on an `authority: 'operator'` card receives `403 denied_scope`; a card requesting `blocking: true` with `notify: 'never'` (or `notify: 'always'`) is refused at creation (`invalid_card_policy`) with no state written; opening a 6th open card returns `cards_full`; submitting one of two open blocking cards keeps the task parked in `waiting:card` until the last blocking card closes.

## Evidence

Verified against `main` at `b89c83cf9`:
- **Actor & operator boundary (ADR 0078):** `packages/cezar/src/core/task-actor-policy.ts:33-45` defines `TaskSessionActor`, `TaskActor`, and `OPERATOR_ACTOR`; lines `97-122` define the default-deny `TASK_ACTOR_ALLOWED_ROUTES` allowlist and lines `129-134` match relative paths; lines `181-208` show `authorizeTaskOperation(..., 'steer')` (rejects `done`/`review`/`failed`) vs `authorizeTaskAnswer` (direct supervision check).
- **Structured question contract:** `packages/contract/src/ask-schema.ts:6-60` defines `ASK_LIMITS` (`context: 20_000`, `header: 12`, `questions: 4`), `askContextSchema`, `askOptionSchema`, `askQuestionSchema` (`options` omitted = open text; `2–4` options + `multiSelect` + `allowFreeText`), and `askRequestSchema`. Cockpit UI renders them in `packages/web/src/routes/task-thread/ask-card.tsx`. `pendingAsk` is a transcript fold (`packages/cezar/src/runs/transcript-facts-fold.ts:138`, `packages/contract/src/pending-ask.ts:60`), not a field on `RunSummary`.
- **Blocking human wait & single ask slot:** `packages/contract/src/ask.ts:16-24` (`advancePendingHumanAsk`) holds one active ask per run; `packages/cezar/src/workflows/run/human-waits.ts:22,57-167` defines `pendingQuestion(run)` and manages `HumanWaitEntry` (rendering question-less waits as `PROSE_HUMAN_GATE` at lines `160-163`); `packages/cezar/src/workflows/run/run-finish.ts:102-104` refuses `squawk_done` with `human_question_pending`; `packages/cezar/src/core/completion-obligation-registry.ts:29` defines `CompletionObligationDefinition`; `packages/cezar/src/workflows/run/worker-questions.ts:91-120` formats supervisor question notices; `packages/cezar/src/workflows/question-routing.ts:27-32` closes routed items when the supervisor is finishing, stopping, or deleting history.
- **Supervisor notices:** `packages/cezar/src/workflows/run/supervisor-notices.ts:21-83` provides deterministic `parkNoticeId` / `holdNoticeId` helpers (for worker → direct supervisor notices while the supervisor awaits the worker); `packages/cezar/src/core/uuid-from.ts:7` builds deterministic UUIDs.
- **Attention, lifecycle events, Activity, and grouping:**
  - `packages/contract/src/attention.ts`: `ATTENTION_RUNGS` (`53-71`), `AttentionInput` (`106-107`), `ATTENTION_LADDER` (`222-231`), `deriveAttention` (`246-257`), `rungNeedsYou` (`265-267`), `needsYou` (`271-273`, already checks `archived`), `deriveTaskState` (`332-342`).
  - `packages/cezar/src/runs/lifecycle.ts:21,122-157` (`AttentionSnapshot` at line `21`; `deriveAttentionSnapshot`, `attentionSnapshotChanged`, `publishRunWrite` at lines `122-157`) publishes `run.attention-changed` only when `rung`, `taskState`, or `asksQuestion` changes.
  - `packages/contract/src/activity.ts:153` defines `activityRunSchema` (`ActivityRun`); `packages/cezar/src/activity/read-model.ts:137,172` and `packages/web/src/routes/activity/activity-queue-model.ts:72-76` admit only live, `review`, or `failed` runs and check `rungNeedsYou(task.rung)`.
  - `packages/web/src/lib/task-groups.ts:70-75,103-109,196-219` defines `loudestMember`, `bucketOf` (via `needsYou`), and `compareRuns` (pins first at `205-208`, then `statusWeight`).
  - `packages/contract/src/project-signal.ts:52` derives `runSignalCategory` via `needsYou`.
  - `packages/web/src/lib/attention.ts:40-42` (`wantsAttention`), `notifications.ts:92-97`, `task-model.ts:196,215` (urgent row tint), and `packages/cezar/src/workflows/run/task-wait-match.ts:63-71` / `packages/cezar/src/server/task-wait.ts:188` read rung/attention events.
- **Persistence & schema:** `packages/cezar/src/runs/run-database-version.ts:6` is at `RUN_DATABASE_SCHEMA_VERSION = 17`. The live `runs` table (`packages/cezar/src/runs/run-database-migrations.ts:196-232`) stores full `RunRecord` JSON in `data` (`212`) and `toRunSummary(run)` JSON in `summary` (`213`); `runs_client_request_id` (`69,225`) is non-unique. `packages/contract/src/runs.ts:346,491,614-620,936` defines `parkReason` (`'turn' | 'hold' | 'closing-wakes'`), strips unknown summary keys (`SUMMARY_OPTIONAL_KEYS`), and requires UUID `clientRequestId`. `packages/cezar/src/runs/raw-record.ts:48` preserves unknown record keys via `collectRawExtras`. `packages/cezar/src/runs/run-row.ts:17-29,85-105` defines `isLiveRecord`. `packages/contract/src/wait-limits.ts:7` defines `LAST_WAITS_LIMIT = 16`.
- **Continue & runs state machine:** `packages/cezar/src/workflows/continuation-admission.ts:98-112,258-260,283-295,343-366` refuses Continue on active/non-continuable runs (`409` in `runs-routes.ts:581`), refuses roots with `no agent session to resume`, and requires an active parent/supervisor for workers; Continue body field is `text` (`packages/contract/src/run-requests.ts:23-31`). `packages/cezar/src/workflows/run-states.ts:124,141,178-192` records all `RUN_EXITS` transitions.
- **Archive, retention, merge, and claims:** `packages/cezar/src/runs/run-archive.ts:83-94` (`completionArchiveBlocker`), `98-111` (`stageArchive`), `139-149` / `record-write-rules.ts:290-314` (`archiveWhenDone`), `219` (`archiveAfterMerge`), `385-416` (`archiveFinished`, passing full `RunRecord`s at line `390`); `packages/cezar/src/runs/run-retention.ts:234,247` (passing full `RunRecord`s); `packages/cezar/src/runs/archive-family.ts:124-140` (`archiveMemberPendingBlocker`); `packages/contract/src/run-predicates.ts:127-134,212-222` (`isSweepable`, `SWEEPABLE_RUN_RULE`, `RETENTION_RUN_RULE`); `packages/cezar/src/server/archive-on-merge.ts:25-46,64` (`mergedPullRequestsByHost`, `ArchiveOnMergeCoordinator`, gated by `packages/cezar/src/archive-on-merge-setting.ts:3-19` and `runs_archive_on_merge` at `run-database.ts:638-645`); `packages/cezar/src/server/completion-actions.ts:145-206` (reusable merge checks); `packages/cezar/src/core/forge-registry.ts:181,208,210` (`ForgeProjectClient.prMergeState` and `mergePR` are optional); `packages/cezar/src/runs/run-pins.ts:12` (`RunPinHolder`); `packages/cezar/src/workflows/run/run-guards.ts:36` (`familyOf(record)`); `packages/cezar/src/runs/run-claims-topic.ts:210` (`claimFamilies`).
- **Registries & plugin seam:** `packages/cezar/src/core/registry.ts:24` (`createKeyedRegistry`); `packages/cezar/src/boot.ts:69-123` (`sealRuntime`); `packages/cezar/src/plugin/api.ts` (`SquawkPluginApi`, re-exported by `plugin/index.ts`); `packages/cezar/src/built-in-tools.ts:1-9`.

## Design

### 1. Core primitive: the four controller arguments

Every Supervisor Card is a durable record attached to a run (`RunRecord.cards`) governed by four controller properties plus the kind's typed payload:

| Property | Values | Owner | Meaning |
| --- | --- | --- | --- |
| `kind` | `'question' \| 'manual' \| 'start_task' \| 'merge_pr' \| <plugin>` | Kind registry | Declares field schema, UI shape, authority, allowed policies, and submit handler. |
| `authority` | `'supervisor' \| 'operator'` | Kind definition (enforced by controller) | `'supervisor'` allows the human (on roots) or direct parent task (on workers). `'operator'` allows only `OPERATOR_ACTOR` in the cockpit — never a task actor. |
| `blocking` | `boolean` | Controller (bounded by kind) | `true`: joins the run's blocking barrier (`kind: 'card'` wait), refuses `squawk_done` (`blocking_card_pending`), ranks at the top of **Needs you**. It holds no delivery: worker and peer messages, routed parent answers and resolved wait results are delivered beside it, and it stays open (§2). `false`: surfaces immediately, does not block `squawk_done`, survives `done`. |
| `notify` | `'never' \| 'while-open' \| 'always'` | Controller (bounded by kind) | What happens to the task after submit. `'never'`: clear silently. `'while-open'`: send `source: 'lifecycle'` notice only if `running` or `waiting`; leave settled tasks closed. `'always'`: notify if open, or trigger explicit `Continue` if `done`. |

#### Validity of all 6 `(blocking, notify)` combinations

| `blocking` | `notify: 'never'` | `notify: 'while-open'` | `notify: 'always'` |
| --- | --- | --- | --- |
| `true` | **Refused** (`invalid_card_policy` — would deadlock a blocked task) | **Valid: Stop & wait** (pauses turn, blocks `done`, wakes on submit) | **Refused** (`invalid_card_policy` — redundant because a blocked task cannot reach `done`) |
| `false` | **Valid: Silent** (clears without telling the task) | **Valid: Notify open** (lifecycle notice if `running`/`waiting`; silent if `done`) | **Valid: Notify or continue** (lifecycle notice if open; explicit `Continue` if `done`) |

Per-kind bounds:
- `question`: `authority: 'supervisor'`, `notify: 'never'` disallowed. Default: `blocking: true, notify: 'while-open'`.
- `manual`: `authority: 'supervisor'`, all 4 valid `(blocking, notify)` pairs allowed. Default: `blocking: false, notify: 'while-open'`.
- `start_task`, `merge_pr`: `authority: 'operator'`, all 4 valid `(blocking, notify)` pairs allowed. Default: `blocking: false, notify: 'while-open'`.
- `review_threads`: `authority: 'operator'`, only `blocking: false, notify: 'always'`.

### 2. Blocking barrier and dedicated `card` wait kind (Slice 2)

A run may hold **multiple open `blocking: true` cards at once** (up to `CARD_OPEN_LIMIT = 5`, with no `card_blocking_busy` refusal) so the human can clear every prerequisite in one sitting without intermediate wake turns:
- All open `blocking: true` cards on a run share **one dedicated built-in wait (`kind: 'card'`, carrying `cardIds: string[]`)** registered in `packages/contract/src/waits.ts` (`waitSchema`), `packages/contract/src/waiting-on.ts` (`WaitingOn`), and `packages/cezar/src/workflows/run/wait-kinds.ts` (`WAIT_KINDS`), rather than reusing `HumanWaitEntry` without `questions` (which avoids colliding with `PROSE_HUMAN_GATE`, `askSeq`, and `task.question` webhooks). When the turn ends on an open `card` wait, the run parks with `parkReason: 'turn'` (`contract/src/runs.ts:346`).
- **Barrier wake rule for outcome delivery:** Submitting a blocking card commits its `outcomeSummary` and `outcomeData`. If other `blocking: true` cards remain `open` or `submitting`, the run stays parked in `waiting:card`. When the **last** open blocking card closes, the `card` barrier wait resolves and wakes the agent **once** with every resolved card's outcome bundled in submission order.
- **Question answered by message** (hearsay-tools/squawk#5250): the message itself carries the answer. Detach the card without adding its answer to the bundle. Keep open siblings; on the last detach resolve only saved sibling outcomes, or cancel an empty wait. Recovery exceptions are in Table 2a and [Questions §§5 and 7](2026-12-10-questions-as-cards.md).
- **Clearing a blocking card (`squawk_action clear`):** Removes that card from the barrier wait; if it was the last open blocking card, cancels the `card` wait cleanly.
- **`squawk_ask` on the barrier (hearsay-tools/squawk#5226):** each `squawk_ask` opens a `question` card on the `card` barrier wait; it has no `human` wait. A native runner's ask keeps its own `human` wait until hearsay-tools/squawk#5233; if both are open, the run stays parked until both resolve.
- `squawk_done` refuses while any `blocking: true` card is open with code `blocking_card_pending` via a registered `CompletionObligationDefinition` (`packages/cezar/src/core/completion-obligation-registry.ts:29`).
- **Deliveries beside open cards (owner decision 2026-12-10, hearsay-tools/squawk#5226):** open blocking cards hold no delivery. A worker message, a peer message, a routed parent answer and a resolved wait result (timer, PR, worker, process, peer, request, subagent) are delivered beside them: the agent runs a turn, every card stays open and answerable, and the run parks on the `card` barrier again. Only a live native ask takes nothing but its answer.
- A bare operator `Continue`, which carries no message, refuses while any `blocking: true` card is open (`pending blocking card`). A `Continue` with a message is delivered beside the cards.
- Operator **Finish** refuses while any `blocking: true` card is open, except `question` cards: Finish closes them unanswered (`closeOnFinish`), as it closed an open question before.
- Operator **Stop** cancels the `card` wait, moves the run to `cancelled`, and marks every open blocking card `phase: 'cleared', resolvedBy: 'stop'`, `question` cards included (hearsay-tools/squawk#5226). Non-blocking cards survive `cancelled` until dismissed or archived.

### 3. Card record shape, storage, and limits

```ts
export type CardPhase = 'open' | 'submitting' | 'submitted' | 'dismissed' | 'cleared';
export type CardAuthority = 'supervisor' | 'operator';
export type CardNotify = 'never' | 'while-open' | 'always';

export interface SupervisorCard {
  id: string;                 // UUID
  key?: string;               // Optional per-run dedup key (e.g. "merge_pr:5017")
  kind: string;               // Registered kind id
  authority: CardAuthority;   // Copied from kind definition at creation
  blocking: boolean;
  notify: CardNotify;
  phase: CardPhase;
  title: string;              // 1..160 chars
  context?: string;           // Optional Markdown (<= 20_000 chars, matches ASK_LIMITS.context)
  payload: Record<string, unknown>; // Validated by kind inputSchema
  createdAt: string;
  updatedAt: string;          // Content version of an open card ([Decision cards](2026-12-22-decision-cards.md) §3 "Stale display")
  touchedAt?: string;         // Last write of an open card without new content; the PR sweep reads it
  createdByRunId: string;
  resolvedAt?: string;
  resolvedBy?: 'operator' | 'parent' | 'agent' | 'auto-clear' | 'archive' | 'stop';
  outcomeSummary?: string;    // Short structured summary returned by handler (<= 1_000 chars)
  outcomeData?: Record<string, unknown>; // e.g. { taskId } or { mergeSha }
  waitId?: string;            // Present when blocking: true (links to the run's shared kind: 'card' barrier wait)
  submitToken?: string;       // Fresh UUID minted per open -> submitting transition
  submitStartedAt?: string;   // Timestamp for crash reconciliation
  submittedValues?: Record<string, unknown>; // Validated operator-edited submit values persisted before execution
  effectiveTarget?: Record<string, unknown>; // Resolved external identity (e.g. edited PR identity) persisted with submitToken
  deliveryPending?: 'notify' | 'continue';   // Durable wake intent cleared once notice or Continue admission commits
}

export interface SupervisorCardSummary {
  id: string;
  kind: string;
  authority: CardAuthority;
  blocking: boolean;
  notify: CardNotify;
  phase: 'open' | 'submitting';
  title: string;
  pr?: ArchivePullRequestIdentity; // Present for merge_pr or PR-linked manual cards
}
```

Storage & compatibility rules (zero SQLite schema bump):
- `RUN_DATABASE_SCHEMA_VERSION` stays `17`.
- Add `cards: z.array(supervisorCardSchema).optional()` on `runRecordSchema` (**optional, never `.default([])`**, to avoid write amplification on untouched runs).
- Add `openCards: z.array(supervisorCardSummarySchema).optional()` and `hasPendingCardDelivery: z.literal(true).optional()` on `runSummarySchema` (`packages/contract/src/runs.ts:491`), `SUMMARY_OPTIONAL_KEYS` (`runs.ts:614-620`), `RunIndexEntry`, host index rows, and `activityRunSchema` (`packages/contract/src/activity.ts:153`, populated in `packages/cezar/src/activity/read-model.ts:172`). `toRunSummary(run)` emits `openCards` only when open/submitting cards exist and `hasPendingCardDelivery: true` only when a `submitted` card still holds `deliveryPending`.
- Older binaries preserve `cards` in `runs.data` via `collectRawExtras` (`runs/raw-record.ts:48`) but write summaries without `openCards`; on upgrade, reading a run or opening the store tolerates missing `openCards` in stale summaries and re-projects `openCards` on the next write.
- **`isLiveRecord(run)` (`runs/run-row.ts:17-29`) is unchanged for non-blocking cards:** non-blocking cards do NOT force a `done` run to `live = 1`. Blocking cards open a `kind: 'card'` wait in `run.waits`, which `isLiveRecord` already treats as live.
- **Limits:** At most **5 open cards** per run (`CARD_OPEN_LIMIT = 5`, excess returns `cards_full`). Creating with a `key` matching an open card updates it in place (rejected if `phase === 'submitting'`). Retain up to **16 recently closed** cards on `RunRecord.cards` (matching `LAST_WAITS_LIMIT = 16` in `contract/src/wait-limits.ts:7`), **exempting** any closed card still referenced by an open `kind: 'card'` barrier wait or carrying `deliveryPending` so undelivered outcomes can never be evicted; the barrier wait also stores submitted barrier outcomes directly until delivery. Full history lives in the append-only NDJSON transcript (`card.created`, `card.updated`, `card.submitted`, `card.dismissed`, `card.cleared`).
- **Provenance on launched runs (Slice 2):** Add optional `proposedByRunId?: string` (new field) on `runRecordSchema` and `runSummarySchema` so tasks started via `start_task` record `"proposed by task X, approved by operator"`.

### 4. Card Kind Registry and plugin seam

Add `packages/cezar/src/core/card-kind-registry.ts` using `createKeyedRegistry` (`core/registry.ts:24`), sealed in `packages/cezar/src/boot.ts` (`sealRuntime`), and exposed on `SquawkPluginApi` (`packages/cezar/src/plugin/api.ts`, re-exported by `plugin/index.ts`).

```ts
export interface CardKindDefinition<TInput = Record<string, unknown>, TSubmit = Record<string, unknown>> {
  readonly kind: string;
  readonly authority: CardAuthority;
  readonly allowBlocking?: boolean;      // default true
  readonly allowNonBlocking?: boolean;   // default true
  readonly allowedNotify?: readonly CardNotify[]; // default ['never', 'while-open', 'always']
  readonly defaultBlocking: boolean;
  readonly defaultNotify: CardNotify;
  readonly inputSchema: z.ZodType<TInput>;
  readonly submitSchema: z.ZodType<TSubmit>;
  describeUi(input: TInput, ctx: CardUiContext): CardUiDescriptor;
  execute(ctx: CardExecuteContext<TInput, TSubmit>): Promise<CardExecutionResult>;
}
```

Built-in kinds by layer (`packages/cezar/src/lint/layers.json`):
- `manual` — registered in `core/` (no external dependencies; `execute` records completion).
- `start_task` — registered in `shell` (`server/`; `execute` invokes operator `createRun` with `proposedByRunId`, using a fresh UUID `clientRequestId = submitToken`, and returns `{ taskId }`).
- `merge_pr` — registered in `shell` (`server/`, over the core forge seam `ForgeProjectClient.mergePR`, reusing `CompletionActionCoordinator`'s ownership check, `mergeBlocker`, draft-ready promotion, `expectedHeadSha`/`expectedHeadRef`/`requirePassingChecks`, and already-merged handling at `server/completion-actions.ts:145-206`). Because `ForgeProjectClient.mergePR` is optional (`core/forge-registry.ts:181,210`), `merge_pr` card creation refuses with `brief_required` without a `brief` and an `expectedHeadSha` ([Decision Cards](2026-12-22-decision-cards.md) §1), and with `unsupported_forge` when the project's forge cannot merge PRs (and Submit re-checks capability cleanly).
- `review_threads` — registered by the pull requests feature, over `ForgeProjectClient.prReviewThreads` and `mutateReviewThread` ([Decision Cards](2026-12-22-decision-cards.md) §3).
- `question` — registered in `core/` in Slice 4 (converging `squawk_ask`).

### 5. Declarative UI schema and grouped card stack

Every card with the `fields` view renders inside one shared cockpit card shell (header, optional Markdown `context`, body `fields`, controller-derived footer buttons) using six server-described field types; a registered view with `frame: 'own'` draws its own header and footer (see [Supervisor Card Views](2026-12-09-supervisor-card-views.md) §2):

```ts
export type CardField =
  | { id: string; type: 'text'; label: string; defaultValue?: string; placeholder?: string; multiline?: boolean; required?: boolean }
  | { id: string; type: 'single_select'; label: string; header?: string; options: { value: string; label: string; description?: string }[]; defaultValue?: string; allowFreeText?: boolean }
  | { id: string; type: 'multi_select'; label: string; header?: string; options: { value: string; label: string; description?: string }[]; defaultValues?: string[]; allowFreeText?: boolean }
  | { id: string; type: 'toggle'; label: string; description?: string; defaultValue?: boolean }
  | { id: string; type: 'engine'; label: string; runner?: string; model?: string; effort?: string }
  | { id: string; type: 'display'; label: string; value: string; href?: string };
```

- `header` on `single_select` / `multi_select` keeps the 12-character chip limit (`ASK_LIMITS.header`).
- **`advanced`:** Every field type takes an optional `advanced: boolean`, for a field an operator seldom edits. The `fields` view draws the fields without it in order, then every `advanced` field inside one closed disclosure (`CardOptions`). The disclosure is labelled by the descriptor's `advancedLabel` (1–60 characters; "More options" without it), and its summary line shows the current non-empty values of the folded fields, a 40-hex git SHA cut to the shared short SHA and a pull request URL cut to `owner/repo#n`. It starts open when a required advanced field is empty, so a blocked submit is never hidden.
- **`engine`:** The agent pickers (runner, model, effort), drawn with the shared `EnginePills` in the row layout. `runner`, `model` and `effort` are the proposed defaults. The submitted value is `{ runner?, model?, effort? }` under the field id; a missing key means "use the default". The form value is always what the pills show.
- **`single_select`:** A field whose options carry no `description` and that has no `allowFreeText` is drawn as the shared select (`OptionSelect`), with its label above and one grid column from `sm`. Every other choice (options with a `description`, `allowFreeText`, every `multi_select`) is a row of option buttons across the grid. The submitted value is the option's `value` in both forms.
- **`toggle`:** Drawn with the shared `SwitchRow` (a `<label>` row whose `Switch` is the only element with `role="switch"`). Consecutive toggle fields read as one list: divided rows below `sm`, two columns from `sm`.
- **Phone context:** For every card drawn in the shared dock shell (every view except `frame: 'own'` and `pull-request`, which folds its context), a `context` longer than three lines shows three lines on a phone and expands on tap.
- **`question`:** Agent dynamically supplies 1–4 questions (preserving `ASK_LIMITS` and `ask-schema.ts`). An ask-linked card names the `question` view (see [Supervisor Card Views](2026-12-09-supervisor-card-views.md) §2); a `question` card without a linked ask draws the `fields` view.
- **`manual`:** Zero input fields (optional `display` link pill if `url` is given). Compact checkable row.
- **`start_task` / `merge_pr` / plugins:** The kind owns the fixed `fields` list (`start_task`: `task`, `title` and `workflow` text fields, one `engine` field, the `worktree` and `autonomous` toggles; `merge_pr`: the `method` select, the `requirePassingChecks` and `markReady` toggles, then the `advanced` fields `prUrl` or `prNumber`, `expectedHeadRef` and `expectedHeadSha`, under the `Merge target` disclosure, below the brief and live facts of the `pull-request` view); the agent supplies prefilled values validated by `inputSchema`, editable by the human before submit. `start_task` names the `task-launch` view (the New Task editor, the pickers and one **Execution settings** disclosure; on a phone the editor opens in a bottom sheet behind one preview row, see [Supervisor Card Views](2026-12-09-supervisor-card-views.md) §2).
- **Button copy safety:** Whenever submitting a card can trigger `Continue` on a settled task (`notify: 'always'` and `run.status` is `'done'`, `'review'`, or `'failed'`), the cockpit renders an explicit resume label (`Done & continue`, `Start task & continue`, `Merge & continue`, `Answer & continue`), matching Recorded Decision D1.
- **Card dock:** Where the decision column fits on Session, it holds the cards instead of the dock ([Thread §3](2026-12-28-thread-page.md#3-the-decision-452-px)). Otherwise the task renders its open cards in the dock above the composer (one strip with a link per card with a form, one **To do** link for grouped checklist items, desktop barrier text when 2+ blocking items are open, and at most one open card at a time — see [Supervisor Card Views](2026-12-09-supervisor-card-views.md) §3).

### 6. Attention, lifecycle events, notifications, Activity, and archive rules

- **`AttentionInput`, `ATTENTION_LADDER`, and `needsYou` (`packages/contract/src/attention.ts:106-107,222-231,271-273,332-342`):**
  - Widen `AttentionInput` with `openCards?: readonly SupervisorCardSummary[]` and `cards?: readonly SupervisorCard[]`.
  - Add helper `hasOpenCard(run)` checking BOTH `run.openCards?.length` (on `RunSummary` / index rows) and `run.cards?.some(c => c.phase === 'open' || c.phase === 'submitting')` (on full `RunRecord`s). Add `hasOpenCard(run)` inside `needsYou(run)` so lint rule `cez/attention-bucket-compare-outside-owner` stays satisfied and `listCounts`, `sidebarCounts`, and `runSignalCategory` (`contract/src/project-signal.ts:52`) work automatically.
  - Keep `deriveAttention(run)` returning the run's true execution rung and dot (`running`, `waiting-for-ci`, `done`) for non-blocking cards. For Slice 2 blocking cards (`waitingOn?.kind === 'card'`), extend `ATTENTION_LADDER` (`attention.ts:224`) to match `waitingOn?.kind === 'human' || waitingOn?.kind === 'card'` → `'needs-you'`, and extend `deriveTaskState` (`attention.ts:339`) so `kind === 'card'` returns `'needs-you'` (not `'waiting-other'`).
- **Mixed row visual (intentional):** A non-blocking card row intentionally shows its real execution dot (`running` or `done`) paired with the amber urgent row tint (`task-model.ts:196,215`) and a static card badge. `loudestMember` (`task-groups.ts:70-75`) ranks runs with open cards as bucket `'waiting'` for section-header dots so a section of card-only runs does not show a green `done` dot.
- **Needs You ordering and pins (`packages/web/src/lib/task-groups.ts:196-219`):** Keep **pinned runs first** (`compareRuns` at `task-groups.ts:205-208`), and inside both pinned and unpinned groups of the `Needs you` bucket sort by five tiers before recency: (0) `needs-permission`, (1) `needs-you` / blocking card, (2) `needs-review`, (3) non-blocking `operator` card, (4) non-blocking `supervisor` card.
- **Activity read model (`contract/src/activity.ts:153`, `activity/read-model.ts:137,172`, `activity-queue-model.ts:72-76`):** Add `openCards` to `activityRunSchema`, admit unarchived roots with `openCards.length > 0` (even when `status === 'done'`) into the Activity snapshot and retain the count for the working row’s link to Needs you.
- **Lifecycle events, webhooks, browser notifications, CLI, and `task wait`:**
  - Extend `AttentionSnapshot` (`runs/lifecycle.ts:21`, derived at line `122`) with `openCardCount: number` and `hasBlockingCard: boolean`; include both in `attentionSnapshotChanged` (`lifecycle.ts:129-133`) so opening or closing a card emits `run.attention-changed`.
  - **Webhooks (`features/webhooks/webhook.ts`):** When an unarchived root transitions `openCardCount: 0 → >0` and neither `previous.taskState` nor `current.taskState` is already `'needs-you'` (i.e. a non-blocking card opens on a `running`, `waiting-for-*`, or `done` run), fire the existing `'needs-you'` trigger once. A blocking card fires `'needs-you'` once through `deriveTaskState` (`kind === 'card'`); adding a second card while the run already needs you sends no duplicate webhook.
  - **Browser notifications (`web/src/lib/attention.ts:40-42`, `notifications.ts:92-97`):** `wantsAttention` includes `hasOpenCard(run)` on unarchived roots; `diffRunTransitions` fires on `0 → >0` card transition when the run did not already want attention.
  - **CLI projections (`projections.ts:40`):** Include `openCardCount` / `openCards` summary alongside `attentionLabel`.
  - **`task wait --for attention` (`workflows/run/task-wait-match.ts:63-71`):** Matches **blocking** cards (`hasBlockingCard === true` / `'needs-you'` rung); ignores **non-blocking** cards (which route to parents via `source: 'lifecycle'` notices instead of blocking waits).
- **All five archive / sweep paths (family-wide, NULL-safe, and pending-delivery-safe):**
  Define `hasCardArchiveBlocker(run)` as `hasOpenCard(run) || hasPendingCardDelivery(run)` (checking both `RunSummary` fields `openCards`/`hasPendingCardDelivery` and full `RunRecord.cards` for `phase === 'open' || phase === 'submitting' || deliveryPending !== undefined`).
  1. **Manual `Archive` (`stageArchive`, `runs/run-archive.ts:98-111`):** Always allowed with no confirmation dialog; transitions open non-blocking cards across the family to `phase: 'cleared', resolvedBy: 'archive'` and clears any `deliveryPending` silently.
  2. **`archiveWhenDone` (`completionArchiveBlocker`, `runs/run-archive.ts:83-94`):** Blocked while any run in the family satisfies `hasCardArchiveBlocker(run)`.
  3. **`archiveFinished` sweep (`isSweepable` / `SWEEPABLE_RUN_RULE.sql`, `contract/src/run-predicates.ts:127-134`, `runs/run-archive.ts:385-416`):** Blocked while the root OR any direct worker in its family has an open card or pending card delivery. `SWEEPABLE_RUN_RULE.sql` uses NULL-safe `IFNULL(json_array_length(json_extract(summary, '$.openCards')), 0) = 0 AND json_extract(summary, '$.hasPendingCardDelivery') IS NOT 1`; `isSweepable` uses `hasCardArchiveBlocker(run)` (covering full `RunRecord`s passed at `run-archive.ts:390`); and `archiveFinished` checks family workers before `applyArchivedCascade`.
  4. **`archiveOnMerge` (`archiveMemberPendingBlocker`, `runs/archive-family.ts:124-140`, `run-archive.ts:219`):** Blocked by any run in the family holding `deliveryPending` or an open card whose PR is **not** among the merged PRs settled by that pass.
  5. **History retention (`RETENTION_RUN_RULE`, `contract/src/run-predicates.ts:212-222`, `runs/run-retention.ts:234,247`):** Blocked while the root or any direct worker in its family has an open card or pending card delivery (`IFNULL(json_array_length(json_extract(summary, '$.openCards')), 0) = 0 AND json_extract(summary, '$.hasPendingCardDelivery') IS NOT 1` in SQL; `hasCardArchiveBlocker(run)` on in-memory `RunRecord`s and family workers before cascading archive).
- **Slice 3 PR-merge auto-clear query:** Because `runs_archive_on_merge` (`runs/run-database.ts:638-645`) selects only cold finished roots when `archiveOnMerge` is enabled, Slice 3 adds a dedicated bounded pass (reusing `mergedPullRequestsByHost` from `archive-on-merge.ts`, running independently of `archiveOnMerge`) querying unarchived runs where `IFNULL(json_array_length(json_extract(summary, '$.openCards')), 0) > 0` (covers roots and workers, live and `done`). When a PR is reported `MERGED`, its linked `merge_pr` or `manual` card transitions to `phase: 'cleared', resolvedBy: 'auto-clear'` and delivers a lifecycle notice if `notify === 'while-open'` and the task is `running`/`waiting`. Background auto-clear **never** triggers `Continue` on a `done` task (even when `notify === 'always'`).

### 7. Agent tools, HTTP routes, and authorization

- **Keep `squawk_ask`** for agents (dedicated blocking question wrapper); since hearsay-tools/squawk#5226 it opens a `question` card.
- **Add `squawk_action`** (`packages/cezar/src/built-in-tool-definitions.ts`, available to root and worker tasks):
  - `action: 'set'` (`kind`, `title`, optional `key`, `context`, `payload`, `blocking`, `notify`) — creates or updates (by `key`) a card on the calling run.
  - `action: 'clear'` (`cardId` or `key`) — clears an open card on the calling run (and cancels its `card` wait if `blocking: true`).
- **HTTP routes:**
  - `POST /api/v1/p/:projectId/runs/:id/cards/:cardId/submit` — body `{ updatedAt: string; values?: Record<string, unknown> }`. `updatedAt` names the content that was read; other content is refused with `409 card_changed` ([Decision cards](2026-12-22-decision-cards.md) §3 "Stale display").
  - `POST /api/v1/p/:projectId/runs/:id/cards/:cardId/dismiss` — body `{}`.
- **Authorization (`core/task-actor-policy.ts`):**
  - Add `^\/runs\/[^/]+\/cards\/[^/]+\/(submit|dismiss)$` to `POST` in `TASK_ACTOR_ALLOWED_ROUTES`.
  - Add **`authorizeTaskCardAction`** (modeled on `authorizeTaskAnswer` at `task-actor-policy.ts:191-208`, NOT `'steer'`):
    - If `card.authority === 'operator'` and `isTaskActor(actor)` → immediate `403 denied_scope`.
    - If `card.authority === 'supervisor'` and `isTaskActor(actor)` → requires active parent actor, direct supervision (`supervisorIdOf(target) === actorRun.id`), and target not `deleted`, `stopping`, or `historyDeleting`: permits `submit` and `dismiss` on `queued`, `running`, `waiting`, `review`, `done`, and `failed` workers, and `dismiss` only on `cancelled` workers.
    - Dismissing a `blocking: true` card is always refused (`409`).
- **`notify: 'always'` on non-`done` settled root states:**
  - `review`: submits card and invokes operator `Continue` (send-back) with the formatted outcome `text`.
  - `failed`: submits card and invokes operator `Continue` if the target step has a resumable session; otherwise stays `submitted` and returns `{ submitted: true, resumed: false, resumeRefusal: 'no_session' }`.
  - `cancelled`: submits card and records outcome, **never** auto-resumes a cancelled task (`{ submitted: true, resumed: false, resumeRefusal: 'cancelled' }`).

## Plan

Ship incrementally in five standalone slices, keeping `main` green and usable after every slice:

1. **Slice 1a — Card envelope, `manual` kind, server routes, and archive guards:**
   - Add `packages/contract/src/cards.ts`, wire optional `cards` on `runRecordSchema` and `openCards` on `runSummarySchema`, `SUMMARY_OPTIONAL_KEYS`, `RunIndexEntry`, host index rows, and `ActivityRun` (no SQLite schema bump).
   - Add `packages/cezar/src/core/card-kind-registry.ts` (sealed in `boot.ts`, exposed on `SquawkPluginApi`) with built-in `manual` kind.
   - Add `squawk_action` tool, non-blocking controller (`notify: never | while-open | always`), submit/dismiss routes + `authorizeTaskCardAction`, worker lifecycle notice routing, `AttentionSnapshot`/webhooks/CLI projections, and the 5-path archive/retention guards.
2. **Slice 1b — Cockpit UI, Needs You ordering, Activity drawer, and E2E:**
   - Render the grouped card stack in the task thread and Activity drawer, wire the 5-tier Needs-you comparator preserving pinned order and `loudestMember`, add browser notification transitions (`wantsAttention`), and verify desktop/mobile layouts in light and dark mode.
3. **Slice 2 — Blocking barrier (`kind: 'card'` wait) + `start_task` operator kind:**
   - Add the dedicated `card` barrier wait kind supporting multiple open blocking cards (waking once with bundled outcomes when all blocking cards close, `blocking_card_pending`, Stop/Finish transitions).
   - Register `start_task` in `shell` with editable declarative fields, `proposedByRunId` on `RunRecord`/`RunSummary`, fresh UUID `submitToken` per `open → submitting` claim, and crash reconciliation.
4. **Slice 3 — `merge_pr` shell kind + PR-merge auto-clear:**
   - Register `merge_pr` in `shell` reusing `CompletionActionCoordinator`'s merge checks and guarding optional `ForgeProjectClient.mergePR`.
   - Add the unarchived `openCards` auto-clear sweep reusing `mergedPullRequestsByHost` (independent of `archiveOnMerge`; never auto-runs `Continue`).
5. **Slice 4 — Converge `question` (`squawk_ask`) onto the shared Card model:**
   - Register `question` (`authority: 'supervisor'`) on `CardKindRegistry` and render questions inside the unified thread card stack while preserving `squawk_ask`, stored `ask.requested` events, and `worker answer`.

## Case tables

### Both ends — Table 1a: Worker state (creating cards and receiving supervisor settlement)

| Worker state | Worker calls `squawk_action` (send path) | Parent submits / dismisses worker `supervisor` card (settlement path) |
| --- | --- | --- |
| `queued` | Impossible (no live session; session gate refuses). | Allowed (`authorizeTaskCardAction`); outcome queued in worker inbox for start (if `notify !== 'never'`). |
| `running` | Card saved on worker; deterministic lifecycle notice `uuidFrom('supervisor-card:' + workerId + ':' + cardId)` sent to direct parent (if parent is live). | Allowed; outcome delivered to running worker at next model step (`if notify !== 'never'`). |
| `waiting` | Impossible while parked (session gate refuses outside live turn). | Allowed; releases `card` wait if `blocking: true`, or wakes worker with lifecycle notice without closing other waits (`if notify !== 'never'`). |
| `Finish pending` | Impossible (only roots hold `finishRequestedAt`). | Impossible (only roots hold `finishRequestedAt`). |
| `stopping` | Refused (`session` gate). | Refused (`409 incompatible_state`). |
| `review` | Refused (`session` gate). | Allowed; `never`/`while-open` clears silently; `always` resumes via parent `Continue` only if parent/supervisor are live (`continuation-admission.ts:283-295`). |
| `done` | Refused (`session` gate). | Allowed; `never`/`while-open` clears silently; `always` resumes only if worker is not destroyed and parent/supervisor are live. |
| `failed` | Refused (`session` gate). | Allowed; `never`/`while-open` clears silently; `always` resumes only if worker has a resumable step and parent/supervisor are live. |
| `cancelled` | Refused (`session` gate). | Dismiss/clear allowed silently; `notify` delivers nothing and never resumes. |
| `deleted` | Refused (`run_missing`). | Refused (`403 denied_scope` for task actor; `404` for operator). |
| `history deletion pending` | Refused (`historyDeleting`). | Refused (`409 incompatible_state`). |
| `restart` | Persisted in `RunRecord.cards`; deterministic notice id prevents duplicate delivery to parent on recovery. | Any card stuck in `submitting` reconciles under family claim before accepting retries. |
| `other process owns it` | Refused by family claim (`RunWriteRefusedError`). | Route returns `409` without executing handler. |
| `unreadable record` | Fails closed (`session` / store error); writes nothing. | Fails closed (`403 denied_scope` for task actor; error for operator); executes nothing. |
| `older format (pre-cards summary)` | Old binary preserves `cards` in `runs.data` via `collectRawExtras` but omits `openCards` from `runs.summary`. | Re-reads `RunRecord.cards` from `runs.data` on route access; next write repopulates `openCards` in `runs.summary`. |

### Both ends — Table 1b: Parent state (receiving worker card notice and submitting worker cards)

| Parent state | Worker creates a card (parent receives notice) | Parent calls `POST /runs/:workerId/cards/:cardId/submit\|dismiss` |
| --- | --- | --- |
| `queued` | Deterministic `source: 'lifecycle'` notice queued in parent inbox; read when parent starts. | Impossible / refused (`409 incompatible_state`, parent session not active). |
| `running` | Lifecycle notice delivered to parent at next model step (no wake-budget charge). | Allowed for `authority: 'supervisor'` on direct worker (`403 denied_scope` for `operator`). |
| `waiting` | Lifecycle notice wakes parked parent without closing open waits; open question and blocking cards stay open beside it (a live native ask holds it until its answer). | Refused while parked (no active session turn). |
| `Finish pending` | Notice skipped / marked undelivered (matching `question-routing.ts:27-32`); card stays visible in `task_status`/`task_result`. | Refused (`root_finish_pending`). |
| `stopping` | Notice skipped / marked undelivered (matching `question-routing.ts:27-32`). | Refused (`409 incompatible_state`). |
| `review` | Notice skipped (never auto-resumes settled parent); card remains readable in `task_result`. | Refused (parent session not active). |
| `done` | Notice skipped; card remains readable in `task_result`. | Refused (parent session not active). |
| `failed` | Notice skipped; card remains readable in `task_result`. | Refused (parent session not active). |
| `cancelled` | Notice skipped; card remains readable in `task_result`. | Refused (parent session not active). |
| `deleted` | Notice skipped. | Refused (`403 denied_scope`). |
| `history deletion pending` | Notice skipped (matching `question-routing.ts:27-32`). | Refused (`409 incompatible_state`). |
| `restart` | Deterministic notice id prevents duplicate parent inbox entries after crash recovery. | Parent resumes normally; worker's open cards stay queryable via `task_status` / `task_result`. |
| `other process owns it` | Family claim check refuses cross-process write (`RunWriteRefusedError`). | Route returns `409`. |
| `unreadable record` | Fails closed; notice skipped and no corrupt record written. | Fails closed (`403 denied_scope`). |
| `older format` | Parent reads `RunRecord` without `cards` as `[]`; notices remain plain `source: 'lifecycle'` text. | Compatible; route reads full `RunRecord.cards`. |

### Transitions out — affected `RUN_EXITS` and `run-states.ts` rows

`waiting:card` joins `PARKS` in `packages/cezar/src/workflows/run-states.ts` (so `waiting.restart` at line `188` includes it automatically via `parksBut(...)`), and is added explicitly to `waiting.idle` (`186`) and `waiting.wake-no-session` (`189`).

| State | Trigger | Who / what fires it | Behavior at shipped defaults (`RUN_EXITS`) |
| --- | --- | --- | --- |
| `running` | Turn ends with one or more open `blocking: true` cards (`kind: 'card'` barrier wait) | runner | Parks in `waiting:card` (`exit: 'park'`, `parkReason: 'turn'`), Needs you, idle timer armed; refuses `squawk_done` (`blocking_card_pending`). |
| `waiting:card` | Supervisor or operator submits a blocking card while other blocking cards remain open | human / parent | Handler executes and stores outcome on the card; barrier wait stays open and run remains in `waiting:card` (`exit: null`, `to: 'same'`). |
| `waiting:card` | Supervisor or operator submits the **last** open blocking card (live session) | human / parent | Handler executes, `card` barrier wait resolves, all bundled barrier outcomes delivered, run resumes (`exit: 'resume'`, `to: ['running']`). |
| `waiting:card` | Supervisor or operator submits the **last** open blocking card (session closed after idle) (`waiting.wake-no-session` — add `waiting:card` to state list) | human / parent | Handler executes, `card` barrier wait resolves, all bundled barrier outcomes queued as continuation (`exit: 'continue-line'`, `to: ['queued']`, then `running`). |
| `waiting:card` | Human message beside open blocking cards (`waiting.message`, `run-states.ts:178`) | human | Delivered and resumes the run (`exit: 'resume'`, `to: ['running']`); the blocking `card` barrier wait stays open until all blocking cards close. |
| `waiting:card` | Worker or peer message, or routed parent answer, beside open blocking cards (`waiting.worker-wake`, `card.beside`) | worker | Delivered beside the cards and resumes the run (`exit: 'resume'`, `to: ['running']`); the cards stay open and answerable, and the run parks on the barrier again at the turn end. |
| `waiting:card` | Another wait beside the open blocking cards resolves: timer, PR, worker, process, peer, request or subagent (`card.beside`) | watcher | Delivered beside the cards, as a worker message: running for its turn, then parked on the barrier again; the cards stay open. |
| `waiting:card` | Unsolicited runner background activity (`waiting.runner-activity`) | runner | Cancels open timer waits, keeps `card` barrier wait open, moves to `running` (`exit: 'resume'`), re-parks in `waiting:card` at turn end. |
| `waiting:card` | Operator Stop (`waiting.stop`) | human | Cancels `card` barrier wait, marks every open blocking card `cleared` (`resolvedBy: 'stop'`, `question` cards included), moves to `cancelled` (`exit: 'cancel'`). Non-blocking cards survive. |
| `waiting:card` | Operator Stop during pending root Finish (`waiting.stop-root-finish`) | human | Cancels `card` barrier wait, closes every open blocking card (`resolvedBy: 'stop'`), retires pending Finish, moves to `cancelled` (`exit: 'cancel-root'`). |
| `waiting:card` | Operator Finish (`waiting.finish`, `waiting.finish-root`, `waiting.finish-root-review`) | human | Refused while any blocking card other than a `question` card is open; `question` cards close unanswered. |
| `waiting:card` | 15 minutes idle without a slot (`waiting.idle` — add `waiting:card` to state list) | timer | Session closes; run stays `waiting:card` with `parkReason: 'turn'` (blocking cards stay open; submitting the last one reopens via continuation). |
| `waiting:card` | Process restart (`waiting.restart` — included via `parksBut(...)`) | recovery | Re-parks in `waiting:card` (`exit: 'park'`) with `card` barrier wait re-armed. |
| `done` / `review` / `failed` | Human submits a `notify: 'always'` card on a root task | human | Card commits `submitted`, then invokes operator `Continue` with formatted outcome `text`: moves to `running` (`exit: 'continue-now'`) or `queued` (`exit: 'continue-line'`), or stays settled if `no_session`. |
| `done` | Background PR-merge auto-clear clears a `notify: 'always'` card | watcher | Card transitions `cleared` (`resolvedBy: 'auto-clear'`); run stays `done` (background sweeps never trigger `Continue`). |

#### Transitions out — interrupted message answers (hearsay-tools/squawk#5250)

These rows qualify the ordinary outcome rows above. Repair changes card and wait records, not the set of run exits.

| State | Trigger | Who fires it | Behavior at shipped defaults |
| --- | --- | --- | --- |
| `waiting:card` | Interrupted submission | Recovery or addressed retry | Apply the proof rules in Questions §7. Unproven attempts need manual input. Detach proven answers; only owed siblings can cause a barrier wake. |
| `queued` / `running` | Accepted Continue / live handoff | Scheduler / runner | Dispatch the saved continuation or finish the live turn normally. Repair neither starts a second turn nor resets the workflow cursor. |
| `waiting:usage-limit` / `waiting:capacity` | Account or slot available | Scheduler | Preserve the hold and backoff until ordinary admission. A receipt does not bypass the line. |
| `waiting:human`, permission or plain | Authorized answer, permission decision or Continue | Human | No new automatic exit for a plain root. Idle workers still settle normally. |
| Worker, peer, subagent or monitoring wait | Settlement, watcher result, deadline or cancellation | Existing wait owner | Independent input keeps its normal wake path. A held card result cannot block it. |
| `failed`, including archived | Startup with saved sibling outcomes | Recovery | Resolve without waking only under the full proof guard below. Stay failed; explicit Continue can collect the result. Stop discards it. |
| Archived live run | Addressed repair of the last member | Operator | Hold the exact sibling result without starting a turn. Archive is not a new run status. |
| `review`, done, cancelled or retired | Late receipt | Recovery | No revival. Review still requires the owner. Stop and pending root Finish take precedence over startup repair. |

### Resume cases — Table 2a: Resuming from a `waiting:card` park (`parkReason: 'turn'`)

| Case | What resumes it, and the step, session, and runner it resumes | Behavior at shipped defaults |
| --- | --- | --- |
| Submit of last blocking card after 15-minute idle close (no live session) | Submitting the last open blocking card resolves the `card` barrier wait and queues a continuation (`continue-line`) for the parked step's `sessionId`, `backend`, and `profileId` (via `workflowCursor` / `continuesStepId`). | Reopens the session cleanly and delivers all bundled barrier card outcomes as the turn's opening input. |
| Restart while parked in `waiting:card` | Recovery keeps `status: 'waiting'`, `parkReason: 'turn'`, and re-arms the open `card` barrier wait without waking the agent. | Already-submitted barrier outcomes stay on `RunRecord.cards`; submitting the remaining blocking cards resolves the barrier and resumes via continuation. |
| Bare human `Continue` racing card submit | `Continue` checks for any open blocking cards and refuses with `409` (`pending blocking card`). | Barrier submission wins cleanly; `Continue` cannot bypass or race open blocking cards. |
| Mixed-runner or multi-step workflow resumed mid-way | Continuation resolves runner, account, and step from `workflowCursor` / `continuesStepId` (`step.backend` / `step.profileId`, ADR 0064). | Resumes the exact parked step on its own runner without replaying earlier steps or switching accounts. |
| Accepted message Continue queued across restart | Scheduler uses the saved step, session and selected runner after capacity and account checks. | Keep the prompt, images, model and effort. A replacement checkpoint or requeue after a lease check does not require another answer. |
| No live session for the accepted continuation | Resume the saved step on its selected runner, opening fresh with the saved prompt if needed. | The checkpoint owns delivery. Do not synthesize a card outcome. |
| Human Continue and automatic wake race | Existing family ownership and admission checks select the execution for the recorded cursor. | An accepted Continue owns its opening. Detach does not queue a competing wake while its checkpoint remains. |
| Owned worker with a proven message answer, no session | Repair the card, barrier and obsolete unread supervisor notice before either run enters admission. Read the updated rows regardless of creation order. | If saved running, use ordinary interrupted-turn recovery on the recorded step and runner, just as after a normal close. If already waiting, settle a closed worker only when no obligations remain. Preserve open siblings, owed inputs and the existing checkpoint owner. |
| Closed waiting worker, live owner or hold | Re-read after conversation delivery. A live session, registered process, active admission or inbox claim keeps ownership. Leave open questions, waits, usage holds, Stop, root Finish and unavailable or foreign families to their existing handlers. | Never derive permission to run from a retained card. Keep invalid-ask failure and CI recovery ahead of ordinary recovery. |
| Closed waiting worker, interrupted opening | After stale-answer retirement, resume the unacknowledged checkpoint through interrupted-turn admission on the saved runner and step. A parent opening needs its matching input ID. Transport delivery alone is not acknowledgement. | Keep attribution and ID. Never send another parent request or answer. Before acknowledgement another restart uses the same opening. Turn acknowledgement consumes the input and clears the checkpoint together. |
| Closed waiting worker, scheduler work | A lifecycle wake pointer is not a payload. Rebuild the wake from eligible owed inputs. With no remaining wait, only an internal deferred wake with current scheduler approval can reopen the worker for these inputs. | No manual Continue authority. Keep budget, backoff, family and capacity checks. Never wake on an empty pointer. |
| Closed waiting worker, queued human input | An existing opening or eligible wake takes the queue with it. Otherwise use ordinary interrupted-turn admission. | Hydrate ordinary entries in order. Send native entries after open. Recovery does not reset budgets. |
| Closed waiting worker, consumed or absent opening | Drop stale pointers, not independent work. If no obligation remains, settle success. | A missing referenced input or conflicting owners instead fail visibly. Keep the queue for an explicit new instruction. |
| Failed with a resolved sibling result | Human Continue uses ordinary step, session and runner selection. | Restart alone does not dispatch. Restore alone does not change failed status. |
| Archived live run with a held result | After manual restore, normal wake admission uses the parked step and its runner, via the line if no session. | Only the sibling is owed. Matching or stale answer retries cannot replay the original. No sibling means no barrier wake. |

### Crash consistency — barrier side of message repair

| Transition | Persisted writes in order | Interruption | On disk | Restart or read | Recovered state |
| --- | --- | --- | --- | --- | --- |
| Owned worker answer | Submit with proof → record answer → detach → retire matching unread question notice | Before any of these writes, including after detach | Proven attempt or submitted outcome; old membership or notice may remain | Under the family claim, finish only proven message answers before deciding to park the worker or admit its supervisor. Repeat from the saved outcome if interrupted. | No stale question wake. Other inputs, consumed notices and live claims are not withdrawn. |
| Worker parks with separate human work | Save queued input or human checkpoint → admit → deliver → acknowledge | Before delivery or after acknowledgement | Pending input survives until queue removal or opening acknowledgement | With no hold, recover pending work even when a prior answer card was pruned. A further restart while queued uses the existing continuation. | After acknowledgement there is no saved work to resume. Never infer new work from card history. |
| Failed with pending sibling results | Resolve wait without wake → publish card updates → normal failed cleanup | Before resolution or after it but before question close | Open barrier with proof, or resolved siblings and possibly a submitting card | Startup checks proof before any update that could cancel waits through family reconciliation. Later wake rearming also preserves resolved results. | Siblings remain owed across repeated restarts. On archived failed rows this pass does not close the card. |
| Archived last detach | Save hold event → detach and resolve | Before or after hold write | Old membership, possibly with hold | Addressed retry repeats the hold check and finishes detach. | No wake for the matching result alone. |
| Resolved archived result | Resolve → later card pruning or archive update | After resolution | Wait and hold survive without the card | Startup compares the run, last manual restore time, wait ID and ordered pairs of sibling card ID and resolution time. | Direct and cascading rearchive preserve the hold. A changed restore time or result no longer matches. Independent owed input still permits a wake. |

The failed-run guard requires saved outcomes, a nonempty member list, proof for **every** member (Questions §7), and no other open blocker. A missing, unknown, actively sending or unproven member does not qualify. Without that proof, ordinary failed cancellation still applies; no wait is invented. This is not a change to other terminal states.

The archive hold uses `manualUnarchivedAt` (including absence), not `archivedAt`. Two restores with the same millisecond value are indistinguishable. Earlier unmerged preview IDs based on `archivedResultWaitId` or archive time do not match this projection; those preview results may wake.

### Resume cases — Table 2b: Submitting a `notify: 'always'` card on a settled task (`done` / `review` / `failed`)

| Case | What resumes it, and the step, session, and runner it resumes | Behavior at shipped defaults |
| --- | --- | --- |
| Queued continuation across a restart | Same `Continue` admission queue persisted in `runs.db`; resumes `workflowCursor` step (or last agent step via `continuesStepId`), same `sessionId` and `backend`/`profileId`. | Card commits `submitted` with `deliveryPending: 'continue'` atomically, then admits the continuation and clears `deliveryPending`; a crash between `submitted` and `Continue` replays idempotently on recovery without re-running `execute()`. |
| Continuation with no session | Operator `Continue` refuses roots with `no agent session to resume` (`continuation-admission.ts:110-112,363-366`). | Card stays `submitted` (external action is never undone); route returns `{ submitted: true, resumed: false, resumeRefusal: 'no_session' }` so the UI shows the card succeeded without resuming. |
| Mixed-runner workflow step | `Continue` resolves runner/account from the target step (`step.backend` / `step.profileId`), never the project default. | Card outcome `text` (`contract/src/run-requests.ts:23-31`) is delivered into the resumed step's runner, keeping account affinity intact. |
| Multi-step workflow resumed mid-way | `Continue` respects `workflowCursor` / `continuesStepId` (ADR 0064) and runs a synthetic continuation step for the settled step. | Card outcome `text` is passed as the `Continue` prompt; no workflow cursor is corrupted. |
| Human `Continue` racing a card submit | `Continue` returns `409` (`cannot continue a <status> run` / `run is still active`, `continuation-admission.ts:258-260,343-349`, `runs-routes.ts:581`) if another `Continue` moved the run to `running`/`queued` first. | Card stays `submitted`; on that `409`, the card controller falls back to delivering the outcome as a `source: 'lifecycle'` notice to the now-active run instead of spawning a second session. |
| Reclaimed worktree or swept branch | Uses the ADR 0054 / `hearsay-tools/squawk#5017` `Continue` path: rematerializes from branch or recreates `cez/<id8>` from base if swept. | Card stays `submitted` and recreates the workspace cleanly; if rebuild fails for another reason, the card remains `submitted` and the error surfaces on the run. |

### Lock and ownership cases — all card write paths

Every family claim is keyed by `familyOf(record)` (`workflows/run/run-guards.ts:36`: root ID for both roots and workers). Crash recovery never relies on in-memory `RunPinsTopic` holds (`runs/run-pins.ts:12`); the persisted `phase: 'submitting'` + `submitToken` under the family claim is the durable fence.

| Path | Locks or claims taken, in order | Owner check and result for missing or unreadable record |
| --- | --- | --- |
| Restart: `repairInterruptedAnswers` | 1. Scan in-scope records with a message binding. Check availability, eligibility, activity and Stop by run ID, then Finish by root ID. 2. `claimRunFamily` checks `writeRefusal(run.id)` before acquiring or reusing `claimFamilies([familyOf(run)])`. 3. Preserve failed sibling results before publication. Repair history only if unarchived. | No readable run means no candidate. Skip on a write refusal or failed family claim. A missing root is not Finish proof or a grant: the claim uses the recorded root ID. Worker repair below checks the root record separately. |
| Restart: `repairWorkerAnswers` for a live worker | 1. Keep the root claim above. 2. Check `writeRefusal(supervisorId)` before reading the immediate supervisor. No second family claim. 3. Check family equality, supervisor Stop and eligibility, then read the root by `familyOf(worker)`. Repair by worker ID and retire only the matching unread notice by supervisor ID and worker ask sequence. | A missing supervisor ID, refusal, missing or unreadable supervisor or root, wrong family or ineligible record skips this step. No worker close or notice retirement by this path. |
| Closed wait: `recoverClosedWaitingRun` / `workerHeld` | 1. Re-read by worker ID after conversation delivery. Check waiting status, holds, waits, cards, registered process, active session, inbox claims and Stop by worker ID, then Finish by root ID. 2. Check `writeRefusal(worker.id)` then acquire or reuse the recorded root family claim before deciding recovery or settlement. | Missing or unreadable worker, unavailable store, write refusal or failed claim stops this path. A missing root does not imply Finish or change the claim key. A missing referenced opening input fails visibly and preserves independent queued input. |
| Continue beside a registered process on a waiting worker | Check the process registry by worker ID. With any wait, return the generic waiting refusal without reading the checkpoint. Only a worker without waits reads its private execution checkpoint to select the refusal. No new claim or generation. | Without waits, missing or unreadable execution evidence gives the missing-checkpoint refusal. Even an admissible checkpoint cannot release the registered process hold. |
| `squawk_action set / clear` (agent session tool) | 1. Verify authenticated session & active generation. 2. Acquire family claim `claimFamilies([familyOf(run)])` (keyed by root ID). 3. Validate kind/policy/cap/key, reject if target card is `submitting`, commit updated `RunRecord.cards` + `openCards` summary. | Missing/unreadable run or stale generation returns refusal (`run_missing` / session refusal); another process owning family fails with `RunWriteRefusedError` and writes nothing. |
| `POST /runs/:id/cards/:cardId/submit` (`authority: 'operator'`) | 1. Verify `actor.kind === 'operator'` (no lock yet). 2. Load record, acquire `claimFamilies([familyOf(run)])` + in-process per-card guard (and `maintenance` pin while async handler runs). 3. Compare the submitted `updatedAt` with the card (`409 card_changed`), validate submit values (`submitSchema`), resolve the effective external target identity, compare `updatedAt` again, and compare-and-swap card `open → submitting` with a **fresh UUID** `submitToken`, `submitStartedAt`, `submittedValues`, and `effectiveTarget` (committed write). 4. Execute handler outside DB transaction using the persisted `submittedValues`/`effectiveTarget`: `start_task` calls `createRun` with `clientRequestId = submitToken` (which acquires its own new family claim on the created run; `runs_client_request_id` is non-unique, so in-process dedup + `submitToken` lookup prevent duplicates, and edited retries mint a new token so payload-hash `409 REQUEST_ID_CONFLICT_ERROR` never trips); `merge_pr` runs `CompletionActionCoordinator` merge checks and `forge.mergePR`. 5. Re-acquire claim, verify `submitToken`, commit `submitting → submitted` + outcome + `deliveryPending` (when `notify !== 'never'`), then deliver notice / admit `Continue` and clear `deliveryPending`; release pin in `finally`. | Missing/unreadable record returns `404`/error before taking any claim or running any handler. Another process owning the family returns `409` at step 2 with zero external execution. |
| Concurrent double-click on same card | Second caller hits step 3 and sees `phase === 'submitting'` (or `'submitted'`). | Returns `409 card_already_submitting` (or `409 card_already_submitted`). Never invokes `execute()` twice. |
| Crash during step 4 (`phase === 'submitting'`) or before delivery (`deliveryPending` set) | On next read or boot recovery (scanning unarchived runs with `openCards` or `deliveryPending` without changing `isLiveRecord`) under `claimFamilies([familyOf(run)])`: (a) reconcile any `submitting` card not held by an active in-process submit guard using its persisted `submitToken` and `effectiveTarget` — for `start_task`, search `runs` for `client_request_id = submitToken` (if found → commit `submitted` with that `taskId` + `deliveryPending`; else → revert to `open`); for `merge_pr`, re-read live PR state of `effectiveTarget` via optional `forge.prMergeState` (`core/forge-registry.ts:208`) or `mergedPullRequestsByHost` (if `merged` → commit `submitted` + `deliveryPending`; else → revert to `open` with a note to verify on the forge before retrying); (b) reconcile any `submitted` card still holding `deliveryPending` by idempotently completing its lifecycle notice or `Continue` admission (with deterministic `clientRequestId` / notice ID) and clearing `deliveryPending`. | Never leaves a card wedged in `submitting`, never reconciles against stale unedited targets, never drops a post-submit `Continue` wake across a crash, and never launches duplicate tasks on retry. |
| `POST /runs/:id/cards/:cardId/dismiss` | 1. Verify actor (`OPERATOR_ACTOR` for `operator` kinds; `authorizeTaskCardAction` for `supervisor` kinds). 2. Acquire `claimFamilies([familyOf(run)])`. 3. Verify `phase === 'open'` and `blocking === false`; commit `phase: 'dismissed'`. | Refuses `submitting` (`409`) and `blocking: true` (`409`). Missing/unreadable record fails closed (`404` / `403 denied_scope`). |
| Slice 3 PR-merge auto-clear sweep | 1. Query unarchived candidates with `openCards` (no write lock). 2. Batch-query `mergedPullRequestsByHost`. 3. Per matched run, acquire `claimFamilies([familyOf(run)])`, verify card still `open` and matching PR identity, commit `phase: 'cleared', resolvedBy: 'auto-clear'`, deliver lifecycle notice if `while-open` and live. | Missing, unreadable, or foreign-claimed runs are skipped cleanly (`claimFamilies` skips foreign ownership) with zero writes. |

## Recorded decisions

Approved by the owner on 2026-12-06:

| # | Decision | Accepted choice |
| --- | --- | --- |
| D1 | Name of the third `notify` value | `notify: 'never' \| 'while-open' \| 'always'` (button always shows `& continue` on settled tasks) |
| D2 | Open card cap per run | `5` open cards (deduplicated by `key`) |
| D3 | Archive sweeps (`archiveWhenDone`, `archiveFinished`, `archiveOnMerge`, retention) when cards are open | Block all automatic sweeps while open cards exist; manual Archive always clears them silently |
| D4 | `blocking: true` + `notify: 'always'` handling | Reject explicitly with `invalid_card_policy` |
| D5 | Multiple concurrent blocking cards | Allowed up to `CARD_OPEN_LIMIT = 5` behind one `kind: 'card'` barrier wait (wakes once with all bundled outcomes when the last blocking card closes) |
