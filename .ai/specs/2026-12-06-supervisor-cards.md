# Supervisor Cards
Status: draft

## Goal

Unify blocking questions (`squawk_ask`), non-blocking human action reminders (task `2b2d1620`), and operator-executed proposals (task `77437e70`, such as starting a fresh top-level task or merging a never-list PR) into one core primitive: a **Supervisor Card**.

Today Squawk only models one-shot blocking waits (`squawk_ask`, `squawk_wait`) and terminal `done`. Tasks cannot leave a non-blocking action in **Needs you** across turns or after `done`, and cannot propose an operator-only action (like launching a top-level task under ADR 0078) without requesting broader agent privileges.

Supervisor Cards solve both with one controller and a pluggable kind registry:
- The **controller** owns storage, `blocking`, `notify`, **Needs you** surfacing, and the operator security gate.
- Each registered **kind** (`question`, `manual`, `start_task`, `merge_pr`, or a plugin kind) owns its declarative field schema, `authority` (`supervisor` vs `operator`), and submit handler.
- Agents only **propose**; the supervisor or human operator **acts**. No task gains operator privileges.

## Out of scope

- **Standing PR Watch and Pending Finish** (task `59b01ac8`): watches external forge lifecycles passively in **Waiting outside**; tracked in its own spec. Supervisor Cards compose with it when a PR hits a human-only gate.
- **Custom sandboxed iframe UIs (MCP Apps runtime):** deferred to a later slice after the declarative field schema ships. Any future custom UI may only populate and submit values for a registered card kind; it never runs actions directly (`VISION.md` Out of scope: never external React in the SPA bundle).
- **Rewriting `squawk_ask` internals in Slice 1:** `squawk_ask` stays on its tested `HumanWaitEntry` and `ask.requested` path in Slice 1 and converges onto the shared card registry in Slice 4.
- **GitHub issue closure polling:** auto-clear in Slice 3 reuses only the existing batched merged-PR sweep (`mergedPullRequestsByHost` in `archive-on-merge.ts`), never a new issue poller.
- **New webhook trigger settings:** v1 routes card notifications through the existing `needs-you` webhook trigger.

## Done when

- **Outcome:** An agent can attach one or more cards (`manual`, `start_task`, `merge_pr`, and later `question`) to its task; root cards render in one ordered **Needs you** stack preserving the task's real execution dot (`running`, `waiting`, `done`), execute under the declared `authority`, and deliver outcomes according to `blocking` and `notify`.
- **Proof:** Contract, run-store, actor-policy, workflow, and browser E2E tests pass (`npm run typecheck`, `npm run lint`, Squeal suites, and cockpit screenshots verifying desktop and mobile card stacks in light and dark mode).
- **Failure:** A task actor attempting `POST /runs/:id/cards/:cardId/submit` on an `authority: 'operator'` card receives `403 denied_scope`; a card requesting `blocking: true` with `notify: 'never'` is refused at creation (`invalid_card_policy`) with no state written.

## Evidence

Verified against `main` at `b89c83cf9`:
- **Actor & operator boundary (ADR 0078):** `packages/cezar/src/core/task-actor-policy.ts:33-45,97-134` defines `OPERATOR_ACTOR`, `TaskSessionActor`, and the default-deny `TASK_ACTOR_ALLOWED_ROUTES` allowlist returning `403 denied_scope`.
- **Structured question contract:** `packages/contract/src/ask-schema.ts:6-60` defines `ASK_LIMITS`, `askContextSchema`, `askOptionSchema`, `askQuestionSchema` (`options` omitted = open text; `2–4` options + `multiSelect` + `allowFreeText`), and `askRequestSchema` (`1–4` questions). Cockpit UI renders them in `packages/web/src/routes/task-thread/ask-card.tsx`.
- **Blocking human wait machinery:** `packages/cezar/src/workflows/run/human-waits.ts:57-167`, `packages/cezar/src/workflows/run/run-finish.ts:102-104`, and `packages/cezar/src/workflows/run/worker-questions.ts:91-120` manage `HumanWaitEntry`, ask precedence, `squawk_done` refusal (`human_question_pending`), and `source: 'lifecycle'` parent notices.
- **Supervisor notices:** `packages/cezar/src/workflows/run/supervisor-notices.ts:21-69` delivers deterministic `source: 'lifecycle'` inbox notices to a supervisor without closing open waits or consuming conversation ledger capacity.
- **Attention & grouping:** `packages/contract/src/attention.ts:53-73,222-273` derives one rung per run on `ATTENTION_LADDER` and exposes `needsYou(run)`. `packages/web/src/lib/task-groups.ts:103-109` buckets tasks into `Needs you`, `Working`, `Finished`, and `Archived` via `needsYou(run)`.
- **Persistence without schema bump:** `packages/cezar/src/runs/run-database-version.ts:6` is at `RUN_DATABASE_SCHEMA_VERSION = 17`. `packages/cezar/src/runs/run-database-migrations.ts:58-60` stores full `RunRecord` JSON in `runs.data` and `toRunSummary(run)` JSON in `runs.summary`. `packages/cezar/src/runs/run-row.ts:17-29,85-105` defines `isLiveRecord(run)` (changing it requires a migration to recompute the `live` column).
- **Auto-archive & merged-PR sweep:** `packages/cezar/src/runs/run-archive.ts:83-100` checks `completionArchiveBlocker(root)` before `archiveWhenDone` and clears via `stageArchive`. `packages/cezar/src/server/archive-on-merge.ts:26-61` batches merged-PR checks per forge and host via `mergedPullRequestsByHost`.
- **Sealed registries & plugin seam:** `packages/cezar/src/boot.ts:69-120` registers and seals all core registries at boot; `packages/cezar/src/plugin/index.ts:5-109` exports `SquawkPluginApi` extension types; `packages/cezar/src/built-in-tools.ts:1-9` registers built-in agent tools.

## Design

### 1. Core primitive: the four controller arguments

Every Supervisor Card is a durable record attached to a run (`RunRecord.cards`) governed by four controller properties plus the kind's typed payload:

| Property | Values | Owner | Meaning |
| --- | --- | --- | --- |
| `kind` | `'question' \| 'manual' \| 'start_task' \| 'merge_pr' \| <plugin>` | Kind registry | Declares field schema, UI shape, authority, allowed policies, and submit handler. |
| `authority` | `'supervisor' \| 'operator'` | Kind definition (enforced by controller) | `'supervisor'` allows the human (on roots) or direct parent task (on workers). `'operator'` allows only `OPERATOR_ACTOR` in the cockpit — never a task actor. |
| `blocking` | `boolean` | Controller (bounded by kind) | `true`: opens a blocking human wait, refuses `squawk_done`, holds other wait deliveries until resolved, ranks at the top of **Needs you**. `false`: surfaces immediately, does not block `squawk_done`, survives `done`. |
| `notify` | `'never' \| 'while-open' \| 'always'` | Controller (bounded by kind) | What happens to the task after submit. `'never'`: clear silently. `'while-open'`: send `source: 'lifecycle'` notice only if `running` or `waiting`; leave settled tasks closed. `'always'`: notify if open, or trigger explicit `Continue` if `done`. |

#### Validity of all 6 `(blocking, notify)` combinations

| `blocking` | `notify: 'never'` | `notify: 'while-open'` | `notify: 'always'` |
| --- | --- | --- | --- |
| `true` | **Refused** (`invalid_card_policy` — would deadlock a blocked task) | **Valid: Stop & wait** (pauses turn, blocks `done`, wakes on submit) | **Refused or normalized to `'while-open'`** (a blocked task cannot reach `done`; reject explicitly so callers never pass redundant flags) |
| `false` | **Valid: Silent** (clears without telling the task) | **Valid: Notify open** (lifecycle notice if `running`/`waiting`; silent if `done`) | **Valid: Notify or continue** (lifecycle notice if open; explicit `Continue` if `done`) |

Per-kind bounds:
- `question`: `authority: 'supervisor'`, `notify: 'never'` disallowed (an answer has no external side effect). Default: `blocking: true, notify: 'while-open'`.
- `manual`: `authority: 'supervisor'`, all 4 valid `(blocking, notify)` pairs allowed. Default: `blocking: false, notify: 'while-open'`.
- `start_task`, `merge_pr`: `authority: 'operator'`, all 4 valid `(blocking, notify)` pairs allowed. Default: `blocking: false, notify: 'while-open'`.

### 2. Card record shape, lifecycle, and limits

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
  updatedAt: string;
  createdByRunId: string;
  resolvedAt?: string;
  resolvedBy?: 'operator' | 'parent' | 'agent' | 'auto-clear' | 'archive';
  outcomeSummary?: string;    // Short structured summary returned by handler (<= 1_000 chars)
  outcomeData?: Record<string, unknown>; // e.g. { taskId } or { mergeSha }
  waitId?: string;            // Present when blocking: true (links to HumanWaitEntry)
  submitToken?: string;       // Idempotency token guarding in-flight operator execution
}
```

Limits and invariants:
- **Open cap:** At most **5 open cards** per run (`CARD_OPEN_LIMIT = 5`). Attempting a 6th returns `cards_full`.
- **Deduplication by `key`:** Creating a card with a `key` that matches an existing `open` card on the same run updates that card in place instead of adding a duplicate.
- **Retention:** Keep up to 32 recently closed (`submitted`/`dismissed`/`cleared`) cards on `RunRecord.cards` (trim oldest closed cards, matching `LAST_WAITS_LIMIT` discipline); full history lives in the append-only NDJSON transcript (`card.created`, `card.updated`, `card.submitted`, `card.dismissed`, `card.cleared`).
- **Dismissal:** Only allowed when `blocking: false`. Marks `phase: 'dismissed'`, `resolvedBy: 'operator' | 'parent'`, and never notifies or resumes the task.
- **Agent clear:** The owning task may clear its own open card (marking `phase: 'cleared'`, `resolvedBy: 'agent'`). Clearing a `blocking: true` card also cancels its linked `waitId`.

### 3. Card Kind Registry and plugin seam

Add `packages/cezar/src/core/card-kind-registry.ts` using `createKeyedRegistry`, sealed in `packages/cezar/src/boot.ts`, and exported on `SquawkPluginApi` (`packages/cezar/src/plugin/index.ts`, `api.ts`).

```ts
export interface CardKindDefinition<TInput = Record<string, unknown>, TSubmit = Record<string, unknown>> {
  readonly kind: string;                 // kebab/snake id, e.g. "manual", "start_task", "merge_pr"
  readonly authority: CardAuthority;
  readonly allowBlocking?: boolean;      // default true
  readonly allowNonBlocking?: boolean;   // default true
  readonly allowedNotify?: readonly CardNotify[]; // default ['never', 'while-open', 'always']
  readonly defaultBlocking: boolean;
  readonly defaultNotify: CardNotify;
  readonly inputSchema: z.ZodType<TInput>;
  readonly submitSchema: z.ZodType<TSubmit>;
  /** Declarative UI descriptor rendered by the cockpit (no external React code). */
  describeUi(input: TInput, ctx: CardUiContext): CardUiDescriptor;
  /** Runs on submit after authority, schema, and claim checks pass. */
  execute(ctx: CardExecuteContext<TInput, TSubmit>): Promise<CardExecutionResult>;
}
```

Built-in kinds by layer (`packages/cezar/src/lint/layers.json`):
- `manual` — registered in `core/` (no external dependencies; `execute` records completion).
- `start_task` — registered in `shell` (`server/` / task creation seam; `execute` invokes operator `createRun` with `"proposed by task <id>, approved by operator"` provenance and returns `{ taskId }`).
- `merge_pr` — registered in `feature:github` (or forge seam via `ForgeProjectClient.mergePR`; `execute` merges PR as operator and returns `{ mergeSha, url }`).
- `question` — registered in `core/` in Slice 4 (converging `squawk_ask` onto the shared registry).

### 4. Declarative UI schema and grouped card stack

Every card renders inside one shared cockpit card shell (header, optional Markdown `context`, body `fields`, controller-derived footer buttons) using five server-described field types:

```ts
export type CardField =
  | { id: string; type: 'text'; label: string; defaultValue?: string; placeholder?: string; multiline?: boolean; required?: boolean }
  | { id: string; type: 'single_select'; label: string; header?: string; options: { value: string; label: string; description?: string }[]; defaultValue?: string; allowFreeText?: boolean }
  | { id: string; type: 'multi_select'; label: string; header?: string; options: { value: string; label: string; description?: string }[]; defaultValues?: string[]; allowFreeText?: boolean }
  | { id: string; type: 'toggle'; label: string; description?: string; defaultValue?: boolean }
  | { id: string; type: 'display'; label: string; value: string; href?: string };
```

- **`question`:** Agent dynamically supplies 1–4 questions (preserving `ASK_LIMITS` and `ask-schema.ts`: omitted `options` → `text`; 2–4 `options` + `multiSelect: false` → `single_select`; `multiSelect: true` → `multi_select`; multiple questions render step chips with one Submit button).
- **`manual`:** Zero input fields (optional `display` link pill if `url` is given). Renders as a compact checkable row.
- **`start_task` / `merge_pr` / plugins:** The kind owns the fixed `fields` list; the agent only supplies prefilled values validated by `inputSchema`, and the human can edit any editable field before submitting.
- **Button copy safety:** Whenever submitting a card will trigger `Continue` on a settled task (`notify: 'always'` and `run.status === 'done'`), the cockpit renders an explicit resume label (`Done & continue`, `Start & continue`, `Merge & continue`, `Answer & continue`).
- **Grouped card stack:** One task shows all open cards in one ordered stack above the composer and in the Activity drawer:
  1. Blocking cards (`blocking: true`) first.
  2. Non-blocking operator cards (`authority: 'operator'`).
  3. Non-blocking manual checklist rows (`kind: 'manual'`).

### 5. Agent tools and HTTP API

- **Keep `squawk_ask` unchanged for agents** (dedicated blocking question wrapper so LLMs never misconfigure `blocking` or `notify`).
- **Add `squawk_action`** (built-in tool in `packages/cezar/src/built-in-tool-definitions.ts`, available to root and worker tasks):
  - `action: 'set'` (`kind`, `title`, optional `key`, `context`, `payload`, `blocking`, `notify`) — creates or updates (by `key`) a card on the calling task.
  - `action: 'clear'` (`cardId` or `key`) — clears an open card owned by the calling task.
- **HTTP routes** (registered via `server/`):
  - `POST /api/v1/p/:projectId/runs/:id/cards/:cardId/submit` — body `{ values?: Record<string, unknown>, idempotencyKey?: string }`.
  - `POST /api/v1/p/:projectId/runs/:id/cards/:cardId/dismiss` — body `{}`.
  - **Task actor policy (`core/task-actor-policy.ts`):** Add `^\/runs\/[^/]+\/cards\/[^/]+\/(submit|dismiss)$` to `POST` in `TASK_ACTOR_ALLOWED_ROUTES`, then enforce inside the route handler:
    - If `card.authority === 'operator'` and `isTaskActor(actor)` → immediate `403 denied_scope` (ADR 0078).
    - If `card.authority === 'supervisor'` and `isTaskActor(actor)` → requires `authorizeTaskOperation(caller, actorRun, target, projectId, 'steer')` (direct supervised worker only).

### 6. Storage, attention, archive, and auto-clear

- **Zero SQLite schema bump:** Store `cards?: SupervisorCard[]` on `RunRecord` (`runs.data`) and project slim `openCards?: SupervisorCardSummary[]` on `RunSummary` (`runs.summary` via `toRunSummary()`). `RUN_DATABASE_SCHEMA_VERSION` remains `17`. Old records without `cards` decode as `[]`.
- **`isLiveRecord(run)` unchanged for non-blocking cards:** Non-blocking cards do NOT make a `done` run `live = 1`. Blocking cards open a `HumanWaitEntry` in `run.waits`, which `isLiveRecord` already covers.
- **Attention & Needs You (`packages/contract/src/attention.ts`, `packages/web/src/lib/task-groups.ts`):**
  - `deriveAttention(run)` keeps the run's true execution rung and dot (`running`, `waiting-for-ci`, `done`, etc.) — never overwrites a running or done dot with a blocking `needs-you` rung when only non-blocking cards are open.
  - `needsYou(run)` returns `true` when `run.archived !== true && (rungNeedsYou(deriveAttention(run).rung) || hasOpenCard(run))`.
  - Ordering inside **Needs you**: permission → blocking question/card → review → non-blocking operator cards → non-blocking manual cards.
  - Webhooks: opening a card on an unarchived root task emits through the existing `needs-you` webhook trigger.
- **Archive interaction (`packages/cezar/src/runs/run-archive.ts`):**
  - `completionArchiveBlocker(root)` returns a blocker string when any run in the family has an open card (`run.cards?.some(c => c.phase === 'open' || c.phase === 'submitting')`), so `archiveWhenDone` waits until the human resolves or dismisses open cards.
  - Manual `Archive` (`stageArchive`) transitions open non-blocking cards to `phase: 'cleared', resolvedBy: 'archive'` silently (no warning dialog, no agent notification).
- **PR-merge auto-clear (Slice 3):** `ArchiveOnMergeCoordinator` (`archive-on-merge.ts`) extends its existing `mergedPullRequestsByHost` sweep to include unarchived runs carrying open `merge_pr` cards (or `manual` cards with a parsed PR identity). When GitHub reports `MERGED`, the card transitions to `phase: 'cleared', resolvedBy: 'auto-clear'` and applies its `notify` rule (`while-open` notifies live tasks; `never` or `done` with `while-open` stays silent; `always` on `done` does **not** auto-trigger `Continue` from background polling — only explicit human submission triggers `Continue`!).

## Case tables

### Both ends — worker card proposal and supervisor submission

Applies whenever a worker creates a card (sending a `source: 'lifecycle'` notice to its parent) or a parent submits/dismisses a worker's `authority: 'supervisor'` card.

| Parent or worker state | Worker creates card (send path to parent) | Parent submits / dismisses worker card (settlement path) |
| --- | --- | --- |
| `queued` | Card saved on worker; deterministic lifecycle notice queued in parent inbox (delivered when parent starts). | Parent cannot act while queued (`409 incompatible_state`). Submitting against a queued worker delivers notice to worker inbox on start. |
| `running` | Card saved on worker; lifecycle notice delivered to parent at next model step (no wake-budget charge). | Allowed for `supervisor` kinds (`403 denied_scope` for `operator`). Outcome delivered to running worker at next model step. |
| `waiting` | Card saved on worker; lifecycle notice wakes parked parent without closing open waits (held if parent has a pending `squawk_ask`). | Allowed for `supervisor` kinds. Releases worker's blocking wait (if `blocking: true`) or wakes worker with lifecycle notice without closing other waits. |
| `Finish pending` | Card saved on worker; lifecycle notice cancels or waits behind pending Finish per existing supervisor-notice rules. | Refused for parent actor (`root_finish_pending`); worker with `Finish pending` cannot exist (only roots hold `finishRequestedAt`). |
| `stopping` | Card saved on worker; notice skipped if parent is stopping. | Refused (`409 incompatible_state`) if either actor or target is stopping. |
| `review` | Card saved on worker (still visible in `task_status` / `task_result`); notice skipped (messages never auto-resume settled parent). | Parent in `review` has no active session to act. Target worker in `review`: `while-open` clears silently; `always` requires explicit `Continue` / parent `task_send(resume: true)`. |
| `done` | Card saved on worker (visible in `task_result`); parent is settled, so no wake is attempted. | Target worker `done`: `never`/`while-open` clears card silently; `always` resumes only on explicit human/parent resume call, refused if worker is already destroyed. |
| `failed` | Card saved on worker; settled parent is not woken. | Target worker `failed`: `never`/`while-open` clears card silently; `always` is not auto-triggered unless explicitly resumed. |
| `cancelled` | Card creation refused on cancelled worker (`session` gate). Settled parent is not woken. | Target worker `cancelled`: dismiss/clear allowed; no notice or resume delivered. |
| `deleted` | Refused (`run_missing`). If parent is deleted, notice skipped. | Refused (`404` / `403 denied_scope` for task actor). |
| `history deletion pending` | Card creation refused on deleting worker; notice skipped for deleting parent. | Refused (`409 incompatible_state`, `historyDeleting`). |
| `restart` | Persisted in `RunRecord.cards` and parent inbox; deterministic notice id `uuidFrom('supervisor-card:' + workerId + ':' + cardId)` prevents duplicate delivery on recovery. | Any card stuck in `submitting` across crash reconciles to `open` (if no external receipt) or `submitted` (if external receipt/idempotency key exists) before accepting retries. |
| `other process owns it` | Write refused by family claim check (`RunWriteRefusedError`); caller retries or fails cleanly. | Route checks family claim before mutating; returns `409` if another cockpit process owns the family. |
| `unreadable record` | Fails closed (`403 denied_scope` for task actor; `500`/quarantine error for operator); writes nothing. | Fails closed (`403 denied_scope` for task actor); executes no handler and writes nothing. |

### Resume cases — submitting a card with `notify: 'always'` on a `done` task

Submitting a `notify: 'always'` card on a settled (`done`) root task routes through the exact operator `Continue` path (never a hidden background reopen). Background auto-clear (PR merge sweep) **never** invokes `Continue`.

| Case | What resumes it, and the step, session, and runner it resumes | Behavior at shipped defaults |
| --- | --- | --- |
| Queued continuation across a restart | Same `Continue` admission queue persisted in `runs.db`; resumes `workflowCursor` step (or last agent step via `continuesStepId`), same `sessionId` and `backend`/`profileId`. | Card transitions `submitted` atomically with queueing the continuation; restart drains the queued continuation without re-running the card handler. |
| Continuation with no session | Operator `Continue` opens a fresh session on the step's runner/account with handoff + card outcome text as the prompt. | Works identically to manual `Continue` on a run whose step has no `sessionId`. |
| Mixed-runner workflow step | `Continue` resolves runner/account from the target step (`step.backend` / `step.profileId`), never the project default. | Card outcome is delivered into the resumed step's runner, keeping account affinity intact. |
| Multi-step workflow resumed mid-way | `Continue` respects `workflowCursor` / `continuesStepId` (ADR 0064) and runs a synthetic continuation step for the settled step. | Card submit passes the formatted outcome text as the `Continue` message; no step index is corrupted. |
| Human `Continue` racing a card submit | Both serialize on the run's write revision / active-run gate. | Whichever wins admission starts the continuation; the second sees the run is now `running`/`queued` and delivers its input as a normal live message/notice instead of spawning a second session. |
| Reclaimed worktree or swept branch | Uses the ADR 0054 / `#5017` `Continue` path: rematerializes from branch or recreates `cez/<id8>` from base if swept. | Card submit succeeds and recreates the workspace cleanly; if rebuild fails for another reason, the card stays `submitted` (external action already ran) and the error surfaces on the run. |

### Lock and ownership cases — executing an `authority: 'operator'` card

Applies to `start_task` and `merge_pr`, where an external side effect (creating a new run or calling `forge.mergePR`) occurs outside the SQLite transaction.

| Path | Locks or claims taken, in order | Owner check and result for missing or unreadable record |
| --- | --- | --- |
| `POST /runs/:id/cards/:cardId/submit` (`authority: 'operator'`) | 1. Verify `actor.kind === 'operator'` (no lock yet). 2. Acquire run family claim (`claimFamilies([familyOf(id)])`) + pin run (`runPins.pin(id, 'card-submit')`). 3. Compare-and-swap card `open → submitting` with fresh `submitToken` (committed write). 4. Release DB transaction, execute handler with `clientRequestId = submitToken` (for `start_task`) or PR head check (for `merge_pr`). 5. Re-verify `submitToken` and commit `submitting → submitted` + outcome + notify/Continue; unpin in `finally`. | Missing or unreadable run record returns `404` / error before acquiring any pin or running any handler. Another process owning the family returns `409` at step 2 with zero external execution. |
| Double-click / concurrent submit on same card | Second caller hits step 3 and sees `phase === 'submitting'` (or `'submitted'`). | Returns `409 card_already_submitting` (or idempotent `200` if same `idempotencyKey` and already `submitted`). Never invokes `execute()` twice. |
| Crash during step 4 (between external call and step 5) | On next read/recovery, a card in `submitting` with no live `card-submit` pin is reconciled: for `start_task`, look up `client_request_id = submitToken` in `runs` (if found → mark `submitted` with that `taskId`; else → revert to `open`). For `merge_pr`, revert to `open` (next forge sweep or user click sees `MERGED` and marks `cleared`/`submitted`). | Never leaves a card permanently wedged in `submitting` and never creates duplicate tasks on retry (`runs_client_request_id` index guarantees idempotency). |
| `POST /runs/:id/cards/:cardId/dismiss` | Acquire family claim → check `phase === 'open'` and `blocking === false` → commit `phase: 'dismissed'`. | Refuses `submitting` (`409`) and `blocking: true` (`409`). Missing/unreadable record fails closed (`404` / `403 denied_scope`). |

## Plan

Ship incrementally in four standalone slices, keeping `main` green and usable after every slice:

1. **Slice 1 — Card envelope, `manual` kind, and grouped Needs You UI:**
   - Add `packages/contract/src/cards.ts`, wire `RunRecord.cards` and `RunSummary.openCards` (no SQLite schema bump).
   - Add `packages/cezar/src/core/card-kind-registry.ts` (sealed in `boot.ts`, exported on `SquawkPluginApi`) with built-in `manual` kind.
   - Add `squawk_action` built-in tool (`set` / `clear`), non-blocking controller (`notify: never | while-open | always`), submit/dismiss routes + actor policy, worker lifecycle notice routing, `completionArchiveBlocker` / manual-archive clear, `needsYou(run)` overlay (keeping real execution dot), and the grouped card stack UI in thread + Activity.
2. **Slice 2 — Blocking non-question cards + `start_task` operator kind:**
   - Connect `blocking: true` in the card controller to `HumanWaitEntry` (ask-precedence, `squawk_done` refusal, worker completion gate).
   - Register `start_task` (`authority: 'operator'`) with editable declarative fields (`runner`, `model`, `effort`, `workflow`/`skill`, `prompt`, `base`), `clientRequestId = submitToken` crash-safe execution, and provenance recorded on the created run (`proposedByRunId`).
3. **Slice 3 — `merge_pr` forge kind + merged-PR auto-clear:**
   - Register `merge_pr` (`authority: 'operator'`) via the forge seam (`ForgeProjectClient.mergePR`).
   - Hook open `merge_pr` and PR-linked `manual` cards into `ArchiveOnMergeCoordinator`'s `mergedPullRequestsByHost` batch sweep for automatic clearing on GitHub merge (notifying `while-open` live tasks, never auto-running `Continue` on `done` tasks).
4. **Slice 4 — Converge `question` (`squawk_ask`) onto the shared Card model:**
   - Register `question` (`authority: 'supervisor'`) on `CardKindRegistry` and render existing question cards inside the same unified thread card stack.
   - Keep `squawk_ask` as the dedicated agent tool wrapper and preserve full backward compatibility for stored `ask.requested` events and `worker answer`.

## Open decisions

| # | Decision | Recommended default | Alternative |
| --- | --- | --- | --- |
| D1 | Name of the third `notify` value (`always` vs `reopen`) | `notify: 'never' \| 'while-open' \| 'always'` (clean monotonic triad; button always shows `& continue` on `done` tasks) | `notify: 'never' \| 'while-open' \| 'reopen'` (explicit about reopening in the field value itself) |
| D2 | Open card cap per run | `5` open cards (deduplicated by `key`) | `3` open cards, or `1` manual slot + `3` operator cards |
| D3 | `archiveWhenDone` when cards are open | Hold automatic archive until open cards are submitted or dismissed; manual Archive always clears them silently | Allow `archiveWhenDone` to archive and drop non-blocking cards |
| D4 | `blocking: true` + `notify: 'always'` handling | Reject explicitly with `invalid_card_policy` so callers never send redundant combinations | Silently normalize to `notify: 'while-open'` |
