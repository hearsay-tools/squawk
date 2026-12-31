import { z } from 'zod';
import { agentInputSchema } from './agent-input.ts';
import {
  cockpitItemIdSchema,
  cockpitTaskFilterIdSchema,
  cockpitTaskRowLabelSchema,
  MAX_COCKPIT_TASK_FILTERS,
  MAX_COCKPIT_TASK_ROW_LABELS,
  type CockpitTaskRowLabel,
} from './cockpit-items.ts';
import { projectDelegationSummary, delegationStateSchema, runDelegationSummarySchema, workerContextSchema, workerDestroyRetrySchema } from './delegation.ts';
import { runnerSchema } from './runner.ts';
import { taskStageSchema, runStatusSchema, stepKindSchema, stepStatusSchema } from './run-status.ts';
import { referenceStatusSchema } from './reference-status.ts';
import { previewServerSchema } from './preview.ts';
import { createRunInputBaseSchema } from './create-run-input.ts';
import { executionPolicySchema, startExecutionPolicySchema } from './execution-policy.ts';
import { runWorkflowLabel } from './run-labels.ts';
import { ARCHIVED_RUNS_PAGE_MAX, SQUAWK_CODE_PATTERN } from './run-limits.ts';
import { pullRequestUrlParts } from './pull-request-urls.ts';
import { continuationMessageSchema, queuedMessageSchema } from './queued-messages.ts';
// The chain shapes belong to the workflows family; the run record embeds one, so this file
// consumes them rather than redeclaring. One-way on purpose — see the header of `./workflows.ts`.
import { workflowDefSchema, workflowStepDefSchema } from './workflows.ts';
import { isUsageLimitHold } from './usage-limit-hold.ts';
import { taskWaitExtraSchema, waitDisplaySchema, waitingOnSchema, waitSchema, waitRegistrationReceiptSchema, type WaitingOn } from './waits.ts';
import { computeWaitingOn, hasResolvedWait, questionWaits, runningStandingPrWatchNumber, withRootLedger } from './waiting-on.ts';
import { lastOutputSchema } from './task-output.ts';
import { storedTaskReportSchema } from './task-report.ts';
import {
  cardPullRequestIdentitySchema,
  cardUiDescriptorSchema,
  hasPendingCardDelivery,
  isOpenCardPhase,
  supervisorCardSchema,
  supervisorCardSummarySchema,
  toSupervisorCardSummary,
  type CardPullRequestIdentity,
} from './cards.ts';
import { completionControlsShape, taskAccessShape, wakeLimitShape } from './task-options.ts';
import { taskResultReferenceSchema, workerAcknowledgementSchema } from './task-result.ts';
import { commitShaSchema, taskWorkspaceRemovalSchema, taskWorkspaceSchema } from './task-workspace.ts';

export { taskStageSchema, type TaskStage, runStatusSchema, type RunStatus, stepStatusSchema, type StepStatus, stepKindSchema, type StepKind } from './run-status.ts';

/**
 * The RUNS family of `/api/v1` — a task's record, its lifecycle mutations, and the artifacts
 * (queued prompt stack, commits, git actions) that hang off one run.
 *
 * The record itself is persisted by `src/runs/store.ts`, so these schemas describe a shape that
 * already has a zod definition server-side; they are the WIRE half of it, and the parity guard in
 * `src/server/contract-parity.runs.test.ts` is what keeps the two from drifting.
 *
 * Two things about the mutation responses are deliberate and were measured, not assumed:
 *
 *  - every "did it work" flag is a `z.literal(true)`, not a boolean. Each of those routes answers
 *    409 (or 404) on refusal, so `false` is not a value the 200 branch can carry — the
 *    hand-written DTO's `boolean` invited a re-check the server never needs. `cancelled` is the
 *    one real boolean: `POST /runs/:id/cancel` answers 200 either way.
 *  - `POST /runs/:id/messages` answers a three-way UNION, not one object with three optional
 *    keys. The client narrows on which key is present, and the DTO's flattened shape allowed
 *    `{}` — a payload the route cannot produce.
 */

/**
 * Canonical PR authority retained with an automatic archive receipt. A missing `host` means
 * `github.com`, so identities saved before hosts existed read unchanged (hearsay-tools/squawk#4472).
 */
export const archivePullRequestIdentitySchema = cardPullRequestIdentitySchema;
export type ArchivePullRequestIdentity = CardPullRequestIdentity;
export const mergedPullRequestSchema = archivePullRequestIdentitySchema.extend({ mergedAt: z.string().datetime() });
export type MergedPullRequest = z.infer<typeof mergedPullRequestSchema>;
export const autoArchiveReceiptSchema = z.object({
  reason: z.literal('pull-requests-merged'), archivedAt: z.string().datetime(),
  fingerprint: z.string(), pullRequests: z.array(mergedPullRequestSchema),
});

// ---- the record --------------------------------------------------------------------------

/** Durable completion work. The id fences replies from a previous completion or setting. */
export const completionActionSchema = z.object({
  id: z.string().uuid(),
  phase: z.enum(['pending', 'blocked', 'complete']),
  message: z.string().optional(),
});
const usageCounterSchema = z.number().finite().nonnegative();

/** One step of a run's chain. */
export const stepStateSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: stepKindSchema,
  pluginKind: z.string().min(1).max(64).optional(),
  status: stepStatusSchema,
  iterations: z.number(),
  /** Durable count of onFail retry loops consumed by this check. */
  retriesUsed: z.number().int().nonnegative().optional(),
  tokensUsed: z.number(),
  inputTokens: usageCounterSchema.optional(),
  outputTokens: usageCounterSchema.optional(),
  usageInvocationsStarted: usageCounterSchema.optional(),
  usageInvocationsObserved: usageCounterSchema.optional(),
  usageTurnsStarted: usageCounterSchema.optional(),
  usageTurnsRecorded: usageCounterSchema.optional(),
  usageInvocationEpoch: usageCounterSchema.optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  error: z.string().optional(),
  /** Latest agent session id — `claude --resume <id>` and friends. */
  sessionId: z.string().optional(),
  /** Backend that owns `sessionId`; absent on records written before backend affinity. */
  backend: runnerSchema.optional(),
  /** A runner Squawk no longer ships that this step ran on; its session is gone (hearsay-tools/squawk#3715). */
  removedBackend: z.string().optional(),
  /** Agent account (spec 2026-07-29-agent-profiles) that owns `sessionId` — `default`, or a
   *  stored profile id. The two are a PAIR: a session id only resolves inside the config dir
   *  that created it, so resume and Continue read this rather than the project's current
   *  selection. Absent on records written before accounts existed. */
  profileId: z.string().optional(),
  skillPath: z.string().min(1).optional(), // Host-local copy; project skills are relative to the step's working folder.
  costUsd: z.number().optional(),
  /** Explicit provenance for engine-generated continuation steps. */
  synthetic: z.literal('continuation').optional(),
  /** On a `synthetic` continuation: the workflow step it continues, recorded once at admission
   *  (ADR 0064). It names the step a later Continue of this session runs as, never the workflow
   *  position. Absent on steps saved before it; those resolve to the chain's last agent step. */
  continuesStepId: z.string().optional(),
});
export type StepState = z.infer<typeof stepStateSchema>;

/** Aggregate diff numbers of a run's worktree vs its base (#389). */
export const diffStatSchema = z.object({
  adds: z.number(),
  dels: z.number(),
  files: z.number(),
  /** Additive since #751, and present ONLY when true: the numbers were measured against a
   *  branch the agent checked out into the task's worktree, as the run found it, because the
   *  worktree's HEAD had been repointed off the task's own branch (every review/QA run does
   *  this) and the merge-base anchor would otherwise have reported that branch's entire diff
   *  as this task's. Absent on every normal run and on every record written before #751 — a
   *  consumer that ignores it sees exactly the old shape. */
  repointed: z.boolean().optional(),
});
export type DiffStat = z.infer<typeof diffStatSchema>;

/** One aggregated sample of a run's live process tree (`src/core/process-usage.ts`). */
export const processUsageSchema = z.object({
  /** Sum of `%cpu` across the tree — can exceed 100 on multi-core work. */
  cpuPct: z.number(),
  rssBytes: z.number(),
  procCount: z.number(),
});
export type ProcessUsage = z.infer<typeof processUsageSchema>;

/**
 * The stored run record, as `runs.json` holds it (`src/runs/store.ts`).
 *
 * `archived` is required although the store schema defaults it: a default fills on PARSE, so the
 * key is always present in what the server hands out. Everything else optional here is optional
 * there — these are additive fields, and an absent one means "this run predates it".
 */
/**
 * The worktree setup of a run (#917): written `running` before the first command and settled
 * after the last. Recovery reads it, so a restart during setup requeues the run instead of
 * leaving it failed with no agent session to resume.
 */
export const runWorktreeSetupSchema = z.object({
  status: z.enum(['running', 'done', 'failed']),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  durationMs: z.number().optional(),
  /** One line: "`npm ci` exited 1", "`npm ci` timed out after 900s", "invalid config: …". */
  error: z.string().optional(),
});
export type RunWorktreeSetup = z.infer<typeof runWorktreeSetupSchema>;

// A github.com URL saved before other hosts existed keeps its old grammar, which also took a
// number with leading zeros and `.` or `..` segments: a saved entry must still decode.
const SAVED_GITHUB_PULL_REQUEST_URL = /^https?:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/pull\/(\d+)\/?(?:[?#][^\s]*)?$/i;
function recordUrlNumber(url: string): number | undefined {
  const saved = SAVED_GITHUB_PULL_REQUEST_URL.exec(url);
  return pullRequestUrlParts(url)?.number ?? (saved ? Number(saved[1]) : undefined);
}

/** Task-owned PR evidence (hearsay-tools/cezarion#922); candidates never enter this list. */
export const runPullRequestSchema = z.object({
  number: z.number().int().positive().lt(10_000_000),
  url: z.string().refine((url) => recordUrlNumber(url) !== undefined, { message: 'Expected a PR URL' }).optional(),
  source: z.enum(['declared', 'created']),
}).refine((entry) => entry.url === undefined || recordUrlNumber(entry.url) === entry.number, { message: 'PR URL and number must agree' });
export type RunPullRequest = z.infer<typeof runPullRequestSchema>;

/** The workflow step a run goes on from, and how (ADR 0064). */
export const workflowCursorSchema = z.object({ stepId: z.string(), mode: z.enum(['resume', 'start']) });
export type WorkflowCursor = z.infer<typeof workflowCursorSchema>;

/** Execution-end marker written by the owning process after final autosave for non-worker tasks (E3 S1). */
export const executionEndedSchema = z.object({
  revision: z.number().int().nonnegative(),
  at: z.iso.datetime(),
}).strict();
export type ExecutionEnded = z.infer<typeof executionEndedSchema>;

/** An accepted `squawk_done`: generation, time, and the last event, waits and input then, which order what came after. */
export const doneAcceptedSchema = z.object({ session: z.string(), at: z.string(), seq: z.number().int().nonnegative(), openWaits: z.array(z.string()).max(32),
  settledWaits: z.array(z.string()).max(32), lastInput: z.string().optional(), summary: z.string().optional(), freeTurn: z.literal(true).optional() });
export type DoneAccepted = z.infer<typeof doneAcceptedSchema>;

/** Pending Finish on merge (spec `.ai/specs/2026-12-09-standing-pr-watch.md` §6): keeps a final-step
 *  task in `waiting` while its watched PR merges, transitioning straight to `done` on `MERGED`. */
export const pendingFinishSchema = z.object({
  watchId: z.uuid(),
  prKey: z.string().min(1).max(512),
  summary: z.string().max(2000).optional(),
  acceptedAt: z.iso.datetime(),
  stepId: z.string().min(1),
}).strict();
export type PendingFinish = z.infer<typeof pendingFinishSchema>;

export const squawkCodeSchema = z.string().regex(SQUAWK_CODE_PATTERN);

/** `RunRecord.handoffRecords` as releases with a handoff file wrote it. */
const handoffRecordsSchema = z.object({
  autosave: z.array(z.object({
    at: z.string(),
    note: z.string(),
    periodic: z.object({
      branch: z.string().nullable(),
      count: z.number().int().positive(),
      first: z.string().nullable(),
      latest: z.string().nullable(),
    }).optional(),
  })),
});

const boundedPluginOptions = (max: number) => z.custom<Record<string, boolean>>(values => values !== null && typeof values === 'object'
  && !Array.isArray(values) && Object.keys(values).length <= max && !Object.hasOwn(values, '__proto__'))
  .pipe(z.record(cockpitItemIdSchema, z.boolean()));

/** The boolean plugin options of a saved task (`RunRecord` -> `RunSummary`). A start sends at most
 *  16; the room above them is for an option that Squawk or a plugin adds later. */
export const pluginOptionsSchema = boundedPluginOptions(32);
const startPluginOptionsSchema = boundedPluginOptions(16);

/** A stored run. A new field is optional or has a default, so a row an older version wrote still
 *  parses (`packages/cezar/src/runs/run-record-fields.test.ts` pins the required fields). */
export const runRecordSchema = z.object({
  id: z.string(),
  squawkCode: squawkCodeSchema.optional(),
  title: z.string(),
  /** Display title (#389): auto-derived from the first agent turn, or the user's inline edit
   *  (`PATCH /runs/:id` sets it together with `title`). Show `titleSummary ?? title`. */
  titleSummary: z.string().optional(),
  /** Refreshed on every turn-end; absent until the first turn ends (and on worktree-less runs). */
  diffStat: diffStatSchema.optional(),
  workflow: z.string(),
  task: z.string(),
  /** Prompt messages stacked onto the run while it waited for a free agent slot (#472). Folded
   *  into the prompt at dequeue — never delivered as their own turns. Absent on pre-#472 runs. */
  queuedMessages: z.array(queuedMessageSchema).optional(),
  /** Stop was accepted; execution termination is still pending. */
  stopping: z.boolean().optional(),
  /** Opening Continue message, retained until its first completed turn for crash recovery. */
  continuationMessage: continuationMessageSchema.optional(),
  /** The workflow step the run goes on from (ADR 0064): `resume` continues that step's session (a
   *  failed attempt awaiting CI recovery or a provider retry), `start` runs it after a Continue
   *  completed the step before it. Only the run exits write it (`runs/run-exits.ts`). */
  workflowCursor: workflowCursorSchema.optional(),
  /** An accepted `squawk_done` (ADR 0064, hearsay-tools/squawk#2587): `run-finish.ts` records it,
   *  `turn-settler.ts` decides at each turn end whether it holds and retires it. */
  doneAccepted: doneAcceptedSchema.optional(),
  /** Pending Finish on merge (spec `.ai/specs/2026-12-09-standing-pr-watch.md` §6): set only on the
   *  final workflow step when `squawk_done` meets a merge-in-flight Standing PR Watch. */
  pendingFinish: pendingFinishSchema.optional(),
  /** The last turn carried a malformed explicit structured question. */
  invalidAsk: z.boolean().optional(),
  /** Owned-run authority; absence is legacy, invalid is explicitly quarantined. */
  delegation: delegationStateSchema.optional(),
  /** The task that supervises this one; absent means the human operator supervises it (E5). */
  supervisorRunId: z.uuid().optional(),
  /** Provenance when this task was proposed by another task's `start_task` card and approved by the operator. */
  proposedByRunId: z.uuid().optional(),
  /** Durable non-human input, kept separate from human prompt/answer queues. */
  agentInputs: z.array(agentInputSchema).optional(),
  /** Open and recently resolved waits (spec 2026-10-17-unified-waits): CI, timers and the user. */
  waits: z.array(waitSchema).optional(), waitRegistrations: z.array(waitRegistrationReceiptSchema).optional(),
  /** Settled waits, newest last, capped at `LAST_WAITS_LIMIT`. */
  lastWaits: z.array(waitSchema).optional(),
  /** E3-only task wait extras persisted beside schema-16 on-disk entries (Decision 4). */
  taskWaitExtras: z.array(taskWaitExtraSchema).optional(),
  /** Retained recovery observation when previous wait metadata cannot be trusted. */
  lastWaitsError: z.string().max(256).optional(),
  /** Automatic wakes (timers and nudges) spent since the user last wrote; the budget survives
   *  a restart and a scheduler continuation (hearsay-tools/cezarion#1234). */
  automaticWakes: z.number().int().nonnegative().optional(),
  /** Timer wake-ups spent since the user last wrote, counted apart from `automaticWakes` only while
   *  the run has a `wakeLimit` (hearsay-tools/squawk#188). */
  timerWakes: z.number().int().nonnegative().optional(),
  /** Consecutive wake deliveries that failed; at the bound the run settles `failed` and keeps
   *  its results (hearsay-tools/cezarion#1234). */
  waitDeliveryFailures: z.number().int().nonnegative().optional(),
  /** Dev servers the agent registered with `squawk_preview_serve` (#781). Salvaged per entry on load. */
  previewServers: z.array(previewServerSchema).optional(),
  /** URLs of images and document attachments on the initial task prompt; branch on isImageAttachmentName. */
  taskImages: z.array(z.string()).optional(),
  model: z.string().optional(),
  /** Reasoning-effort pin (#45). Canonical `low`/`medium`/`high`/`xhigh`/`max`.
   *  Absent = harness default. Additive: pre-#45 records omit it and still parse. */
  effort: z.string().max(32).optional(),
  /** Normalized provider/model identity used for attribution and reproducible replay. */
  modelIdentity: z.string().optional(),
  runner: runnerSchema.optional(),
  /** A runner Squawk no longer ships that this run ran on; it continues only on a named runner (hearsay-tools/squawk#3715). */
  removedRunner: z.string().optional(),
  /** The composer's per-task agent account (spec 2026-07-29-agent-profiles), applying to steps
   *  on `runner`. Absent = the run follows the project's own selection. */
  agentProfile: z.string().optional(),
  /** GitHub Agents login used by the last successful launch: null for the host login. Absent when no
   *  launch succeeded, and on records written before a host launch was recorded. */
  agentsLogin: z.object({ login: z.string().min(1), id: z.number().int().positive() }).nullable().optional(),
  /** Echo of the extra system prompt the run used (POST override or config default). */
  systemPrompt: z.string().optional(),
  /** Legacy generated-inbox preference, retained only to read historical run records. */
  generateFollowups: z.boolean().optional(),
  /** Autonomous mode (#autonomous): the run never parks at `waiting` or the terminal `review`
   *  gate. Absent = falsy = not autonomous. */
  autonomous: z.boolean().optional(),
  ...completionControlsShape, ...taskAccessShape, ...wakeLimitShape,
  completionAction: completionActionSchema.optional(),
  archiveBlocker: z.object({
    message: z.string(), runId: z.string().optional(), pullRequestUrl: z.string().optional(),
  }).optional(),
  /**
   * Provenance for a task a project GitHub automation launched (#694). Absent on every ordinary
   * run, which is what makes it additive — the cockpit shows the "from automation" link only when
   * it is there.
   *
   * `event` is a plain string rather than `automationEventSchema`: it is the event NAME the
   * launching definition matched, recorded on the run for the audit trail, and `src/runs/store.ts`
   * persists it as free text so an older Squawk can still read a record written by a newer one.
   */
  automation: z
    .object({
      automationId: z.string(),
      automationRevision: z.number(),
      receiptId: z.string(),
      event: z.string(),
      githubUrl: z.string(),
    })
    .optional(),
  /**
   * Provenance for a task a SCHEDULED automation launched. A separate optional key rather than a
   * loosened `automation`: `runs.json` is parsed as one array, so a downgraded Squawk meeting a
   * record without `githubUrl` would drop every run, whereas an unknown key it simply strips.
   */
  automationTrigger: z
    .object({
      automationId: z.string(),
      automationRevision: z.number(),
      receiptId: z.string(),
      trigger: z.enum(['schedule', 'catch-up', 'manual']),
      /** The scheduled instant (UTC ISO); for `manual`, the launch time. */
      occurrenceAt: z.string(),
    })
    .optional(),
  /** A pending worker destroy's automatic retry state (hearsay-tools/cezarion#879). Here, not in
   *  the strict worker `delegation`, so an older Squawk strips it instead of quarantining the worker,
   *  and keeps it across its own writes. The API shows it as the worker's `destroy.retry`. */
  destroyRetry: workerDestroyRetrySchema.optional(),
  /** Latest persisted task result snapshot pointer (E2, hearsay-tools/squawk#4628). */
  result: taskResultReferenceSchema.optional(),
  /** Accepted execution revision for this task (defaults to 0 when absent; S2 bumps on Continue). */
  executionRevision: z.number().int().nonnegative().optional(),
  /** Transcript sequence before the latest continuation (defaults to -1 when absent). */
  executionStartSeq: z.number().int().nonnegative().optional(),
  /** Non-worker execution-end proof written after final autosave before `run.execution-ended` (E3 S1). */
  executionEnded: executionEndedSchema.optional(),
  /** Supervisor acknowledgements of settled worker revisions, stored top-level on the family root
   *  so older binaries strip and preserve them via raw-record.ts without quarantining the row (D1). */
  workerAcknowledgements: z.array(workerAcknowledgementSchema).max(1_024).optional(),
  /** Accepted per-task boolean plugin choices. Set at task start; a plugin can change its own later. */
  pluginOptions: pluginOptionsSchema.optional(),
  /** The execution policy every process of this task runs under (ADR 0090). Set at creation, never changed. */
  executionPolicy: executionPolicySchema.optional(),
  status: runStatusSchema,
  /** Live native approval attention; grants themselves never persist. */
  hasPendingPermission: z.boolean().optional(),
  /** ISO-8601 instant the pending permission wait began; present only while `hasPendingPermission`
   *  is. Absent on a record written before the field. */
  permissionSince: z.string().optional(),
  /** ISO-8601 instant the run began to wait for the user's next message with no wait or card open
   *  (`waitsForReply`); present only while it does. Absent on a wait that began before the field. */
  replySince: z.string().optional(),
  /** Exact ISO-8601 instant this run resumes itself after a provider usage limit stopped it
   *  (spec 2026-08-03-auto-resume-after-usage-limit). Present only on a `waiting` run with a
   *  pending automatic resume (hearsay-tools/cezarion#1236; a `failed` one before) — its absence
   *  is what "no resume is scheduled" looks like. */
  autoResumeAt: z.string().optional(),
  /** Consecutive automatic resumes since the last human turn, against the safety cap. */
  autoResumeAttempts: z.number().optional(),
  /** Why the hold waits: `usage-limit`, or a `provider-error` retried with back-off (hearsay-tools/squawk#3337). */
  autoResumeReason: z.enum(['usage-limit', 'provider-error']).optional(),
  /** Why a `waiting` run parked (ADR 0064): its own turn (`turn`), an automatic-resume hold
   *  (`hold`), or a session that closed while it held wakes (`closing-wakes`). The exit that parks
   *  the run writes it (`runs/run-exits.ts`); a run that leaves `waiting` keeps it unread. A row
   *  saved before the fact has none. */
  parkReason: z.enum(['turn', 'hold', 'closing-wakes']).optional(),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  /** Names the result the run shows (`observedResult`). The run exit that settles or holds the run
   *  writes it, and the exit that starts work again clears it. Absent on rows saved before it. */
  resultId: z.string().optional(),
  tokensUsed: z.number(),
  inputTokens: usageCounterSchema.optional(),
  outputTokens: usageCounterSchema.optional(),
  costUsd: z.number().optional(),
  pullRequestUrl: z.string().optional(),
  pullRequests: z.array(runPullRequestSchema).optional(),
  /** The PR this task is ABOUT (#407) — auto-discovered from conversation references. Display
   *  tier only: `pullRequestUrl` (the PR this task CREATED) wins, and the action gates ignore it. */
  referencedPullRequestUrl: z.string().optional(),
  /** The PR/issue number this task is ABOUT (task auto-naming spec) — display tier only. */
  prNumber: z.number().optional(),
  issueNumber: z.number().optional(),
  /** Server-side provenance: referenced-issue discovery currently owns `issueNumber`. */
  referencedIssueNumberSeeded: z.boolean().optional(),
  /** 'user' = renamed via PATCH, never auto-overwritten; 'marker' = agent-declared via
   *  HSQ:TITLE (spec 2026-07-18-task-ref-markers); 'auto' = namer-owned. */
  titleOrigin: z.enum(['user', 'auto', 'marker']).optional(),
  /** References the agent declared via HSQ:PR/HSQ:ISSUE markers — authoritative over the namer
   *  for the matching kind. */
  markerRefs: z.object({ pr: z.number().optional(), issue: z.number().optional() }).optional(),
  /** The referenced tier's working set (distinct PR URLs spotted, capped server-side). */
  referencedPrCandidates: z.array(z.string()).optional(),
  /** The issue this task is ABOUT (spec 2026-07-21-report-ref-discovery). Display-only. */
  referencedIssueUrl: z.string().optional(),
  /** The referenced-issue working set, persisted like `referencedPrCandidates`. Capped. */
  referencedIssueCandidates: z.array(z.string()).optional(),
  /** Explicit execution policy. `false` means the run intentionally uses the repo root;
   *  absent on older runs and for the default isolated-worktree mode. */
  worktree: z.literal(false).optional(),
  /** Additive workspace descriptor (`owned`, `shared`, or `project`; E4 Decision 1).
   *  Absent on pre-E4 runs; salvaged on decode if malformed. */
  workspace: taskWorkspaceSchema.optional(),
  /** Durable removal intent for non-worker workspaces (`remove` or `reclaim`; E4 Decision 3). */
  workspaceRemoval: taskWorkspaceRemovalSchema.optional(),
  /** Absent for in-place runs and after an isolated worktree is removed. */
  worktreePath: z.string().optional(),
  branch: z.string().optional(),
  /** Stable baseline for session git views: a worktree's fork ref, or an in-place run's starting commit. */
  baseBranch: z.string().optional(),
  /** Set when count-based retention (#483) reclaimed the worktree DIRECTORY (the branch is
   *  kept): the dir is gone but recoverable. */
  worktreeReclaimedAt: z.string().optional(),
  /** The worktree setup this run's isolated worktree got (#917). Absent when none ran. */
  worktreeSetup: runWorktreeSetupSchema.optional(),
  /** Historical parallel variants (retired): runs sharing a groupId are one group. */
  groupId: z.string().optional(),
  /** Variant letter within the group — 'A' | 'B' | 'C'. */
  variant: z.string().optional(),
  /** Idempotent start (#504): the caller's request id and the hash of the start payload it
   *  named (`src/runs/client-request.ts`). Absent on every run started without one. */
  clientRequestId: z.string().optional(),
  clientRequestHash: z.string().optional(),
  peakRssBytes: z.number().optional(),
  peakProcCount: z.number().optional(),
  archived: z.boolean(),
  archivedAt: z.string().optional(),
  /** Names one archive for its Undo; the workers it took share the id. `pinned` is the pin that Undo
   *  restores: the one the archive cleared, or the user's later choice. */
  archiveReceipt: z.object({ id: z.string(), pinned: z.literal(true).optional() }).optional(),
  autoArchive: autoArchiveReceiptSchema.optional(),
  manualUnarchivedAt: z.string().datetime().optional(),
  /** Pinned to the top of this project's task list (#935) — the `Pinned` group above
   *  `Needs you`. Optional, unlike `archived`: absent IS "not pinned", which is what every
   *  record written before this carries, and the store never writes `false`. Archiving
   *  clears it, because archiving is how a user resigns from a task. */
  pinned: z.boolean().optional(),
  /** When the pin was set. Deliberately WRITE-ONLY today, like the `archivedAt` above it:
   *  ordering inside `Pinned` uses the ordinary status/recency rules, so nothing reads this
   *  yet. It is here because a field on the saved run record is far cheaper to add now than to
   *  add later — "pinned oldest first" and "unpin what you pinned a month ago" both need it,
   *  and neither can be reconstructed after the fact. */
  pinnedAt: z.string().optional(),
  /** Read receipt (#unread-done-items): ISO time the cockpit last opened this run's
   *  thread. A finished (`done`/`failed`) run reads as *unread* until seen since it
   *  finished — see `isUnread()` in the cockpit's `lib/read-state.ts`. Absent on old
   *  runs, on any run not yet opened, and on one deliberately put back to unread via
   *  `POST /runs/:id/unread` (#775) — all three count as unread. */
  seenAt: z.string().optional(),
  currentStepId: z.string().optional(),
  error: z.string().optional(),
  steps: z.array(stepStateSchema),
  /**
   * The persisted workflow definition, so a `queued` run survives a restart — including the ad-hoc
   * "(planned)" chains that exist nowhere else.
   *
   * The definition schema and NOT `z.record(z.string(), z.unknown())`: this key comes off the wire,
   * so its values are whatever `JSON.parse` can produce and nothing else. `unknown` was wider than
   * the server can serialize, and it made the route type unrepresentable here — hono maps `unknown`
   * to its own `JSONValue`, whose index signature admits `object | symbol | undefined`. The fix was
   * at the source: `src/runs/store.ts` persists a typed `workflowDefSchema` now, so the route's own
   * type is this shape and the two-way check in `src/server/contract-parity.runs.test.ts` covers it
   * like every other key.
   */
  workflowDef: workflowDefSchema.optional(),
  /** Autosave records of the retired handoff file. Read from saved runs and ignored; never written. */
  handoffRecords: handoffRecordsSchema.optional(),
  /** The newest autosave commit that the task was told about. */
  autosaveNoticeSha: commitShaSchema.optional(),
  /** When the task was told that its handoff file is retired. */
  handoffRetiredNoticeAt: z.string().optional(),
  /** The agent's last accepted `squawk_report`; absent until the task sends one. */
  report: storedTaskReportSchema.optional(),
  /** Activity's last turn checkpoint, not part of the run summary. */
  lastOutput: lastOutputSchema.optional(),
  /** One value per source, plus the latest facts per created PR. Times are epoch milliseconds. */
  stageHistory: z.object({
    derived: z.object({ value: taskStageSchema.optional(), at: z.number().int() }).optional(),
    declared: z.object({ value: taskStageSchema, at: z.number().int() }).optional(),
    prs: z.record(z.string(), z.object({
      state: z.enum(['open', 'closed', 'merged']).optional(), stateAt: z.number().optional(),
      headSha: z.string().optional(), headAt: z.number().optional(),
      checks: z.enum(['pending', 'failing', 'passing']).nullable().optional(), checksAt: z.number().optional(),
    })).optional(),
  }).optional(),
  /** Supervisor Cards attached to this run (optional; omitted when empty to avoid write amplification). */
  cards: z.array(supervisorCardSchema).optional(),
});
export type RunRecord = z.infer<typeof runRecordSchema>;

/**
 * What `GET /runs` and `GET /runs/:id` answer: the stored record plus host-derived fields.
 * The live `usage` sample is absent for finished runs and wherever `ps` yields nothing.
 * The take-over command uses the server's executable override. Finish eligibility is computed
 * only for detail reads. These fields are never persisted or attached by mutation routes.
 */
export const apiRunSchema = runRecordSchema.extend({
  /** Read-only GET /runs/:id verdict: null permits Finish, a string explains refusal.
   * Absent on lists, stored records and mutation responses; absence is not permission. */
  finishBlocked: z.string().nullable().optional(),
  /** The server's take-over command for the run's latest session, with the executable the server
   *  resolves. Absent without a session or for an id the server refuses. Never persisted. */
  cliResumeCommand: z.string().optional(),
  /** Protocol-only runners cannot hand their session to an interactive terminal. */
  cliHandoff: z.literal(false).optional(),
  /** Server-described UI descriptors for open/submitting cards, keyed by card id. Never persisted. */
  cardUis: z.record(z.uuid(), cardUiDescriptorSchema).optional(),
  /** Server-projected wait display rows for the Overview status card. Never persisted. */
  waitDisplay: waitDisplaySchema.optional(),
  usage: processUsageSchema.optional(),
});
export type ApiRun = z.infer<typeof apiRunSchema>;

// ---- the cross-project index --------------------------------------------------------------

/**
 * One run as a LIST reads it (#817): `GET /run-summaries` answers these for one project, and the
 * workspace index (`GET /api/v1/workspace/runs-index`, the ⌘K palette and the global Tasks page)
 * answers them with a `projectId` for every project at once.
 *
 * Deliberately a separate, slim shape rather than `ApiRun`. `runRecordSchema` carries `task`,
 * `steps[]`, `workflowDef` and the full delegation state — a fat record that is fine for one
 * detail view and absurd for a list of hundreds, times every project in the sidebar. These are
 * the fields the list views read: `runTitle`'s three (`title`, `titleSummary`, `titleOrigin`),
 * `deriveAttention`'s `AttentionInput`, `isUnread`'s `ReadStateInput`, the timestamps `shortAge`
 * reads, and the task table's columns. Adding a field here is cheap; adding the whole record is
 * what this exists to avoid — but note that widening either of those two `Pick`s means widening
 * this too, or list rows silently answer differently from every other surface.
 *
 * `toRunSummary` below is the only projection from a record to this shape. The route, the index
 * and the cockpit's stream patches all go through it, so a list and its stream cannot disagree.
 */
/** Concise 1-line urgent or outcome preview carried on list summaries (hearsay-tools/squawk#4377). */
export const runStatePreviewSchema = z.object({
  kind: z.enum(['ask', 'permission', 'review', 'error']),
  text: z.string().min(1).max(240),
});
export type RunStatePreview = z.infer<typeof runStatePreviewSchema>;

export const runSummarySchema = z.object({
  id: z.string(),
  squawkCode: squawkCodeSchema.optional(),
  title: z.string(),
  titleSummary: z.string().optional(),
  titleOrigin: z.enum(['user', 'auto', 'marker']).optional(),
  status: runStatusSchema,
  hasPendingPermission: runRecordSchema.shape.hasPendingPermission,
  permissionSince: runRecordSchema.shape.permissionSince,
  replySince: runRecordSchema.shape.replySince,
  /** The run's top open wait (`computeWaitingOn`), which `deriveAttention` reads. The wait list
   *  itself stays on the record. */
  waitingOn: waitingOnSchema.optional(),
  /** Distinguish successive decisions and order human waits without sending the wait list. */
  humanWaitSince: z.string().optional(),
  /** A shown human wait has parsed questions. Question cards are listed separately. */
  hasHumanQuestion: z.literal(true).optional(),
  /** Present when a wait has resolved and its wake turn has not started (`hasResolvedWait`):
   *  attention's "resuming" rung. */
  waitWakePending: z.literal(true).optional(),
  /** Only the relationship role and wait phase used by list attention. */
  delegation: runDelegationSummarySchema.optional(),
  /** The task that supervises this one; absent means the human operator supervises it (E5). */
  supervisorRunId: z.uuid().optional(),
  /** Provenance when this task was proposed by another task's `start_task` card and approved by the operator. */
  proposedByRunId: z.uuid().optional(),
  createdAt: z.string(),
  finishedAt: z.string().optional(),
  resultId: runRecordSchema.shape.resultId,
  /** With `status`/`finishedAt`/`archived`, the four inputs `isUnread` reads — what lets the
   *  palette lead with "finished while you weren't looking" across every project, not just the
   *  one you happen to be standing in. */
  seenAt: z.string().optional(),
  /** Always present, like `RunRecord.archived`: absent would read as "not archived", and the
   *  unread rule treats archiving as a stronger "done with this" than reading. */
  archived: z.boolean(),
  /** A run parked by a provider usage limit is `failed` on the record with a resume booked
   *  (spec 2026-08-03-auto-resume-after-usage-limit). Both `deriveAttention` and `isUnread` read
   *  it, so without it here a cross-project row would show a red "failed" dot and land in
   *  Recently finished for work that is simply waiting for its appointment. */
  autoResumeAt: z.string().optional(),
  /** Which hold it is (hearsay-tools/squawk#3337): the row names a provider error instead of a usage limit. */
  autoResumeReason: runRecordSchema.shape.autoResumeReason,
  /** The workflow the run executes — the global Tasks page shows it in a column and groups by
   *  it. Always present on the record (`RunRecord.workflow`), so required here. The display
   *  name, which reads a `(planned)` chain as its first agent's name, is `workflowLabel` below. */
  workflow: z.string(),
  /** The task's branch, when it has one — a column on the global page, and the one field that
   *  makes a cross-project row identifiable at a glance without opening it. */
  branch: z.string().optional(),
  /** When the agent actually started, as opposed to when the task was created. The global page's
   *  age column prefers it and falls back to `createdAt`, exactly as the per-project table does. */
  startedAt: z.string().optional(),
  /**
   * The six fields `taskReference()` (`web/src/lib/tasks-table.ts`) reads to decide a task's PR
   * or issue chip. Carried verbatim rather than pre-resolved into a `{kind, number, url}` on the
   * server, because the rule that picks between them is subtle (#407, #526: a run that REVIEWED
   * a PR must not claim it as its own, an issue-subject run must not adopt an incidental
   * transcript PR) and it already exists, tested, on the client. Resolving it a second time
   * server-side would be a second rule, and the two would drift.
   *
   * Six scalars is still the slim row this schema exists to keep: `steps[]` and `workflowDef`,
   * the expensive half, stay off it.
   */
  pullRequestUrl: z.string().optional(),
  pullRequests: z.array(runPullRequestSchema).optional(),
  referencedPullRequestUrl: z.string().optional(),
  prNumber: z.number().optional(),
  issueNumber: z.number().optional(),
  referencedIssueUrl: z.string().optional(),
  markerRefs: z.object({ pr: z.number().optional(), issue: z.number().optional() }).optional(),
  /** What the run has cost so far. Absent means nothing was recorded, which is NOT `$0` — the
   *  cockpit prints an em dash rather than claiming a measurement that never happened. */
  costUsd: z.number().optional(),
  /** The persisted high-water marks a FINISHED run leaves behind. `usage` below stops existing
   *  the moment the process tree does, so without these a finished row could say nothing at all
   *  about what it took to run. */
  peakRssBytes: z.number().optional(),
  peakProcCount: z.number().optional(),
  /**
   * The live CPU/RSS sample of this run's process tree, attached on the way out exactly as
   * `GET /runs` attaches it (`withUsage`) — never persisted.
   *
   * It can ride a WORKSPACE-level answer because the sampler is process-wide: one Squawk process
   * runs every project's agents, so `currentUsage(runId)` knows about a run whatever project it
   * belongs to. That is what lets a cross-project table show live usage without opening one
   * event stream per project (it could not — the run stream is project-scoped).
   */
  usage: processUsageSchema.optional(),
  /** The Workflow column's text (#817): for a `(planned)` or `(inbox)` chain, its first agent
   *  step's name when it has one, otherwise `workflow`. Derived here because it is the one thing
   *  a list row ever read off `steps[]`. */
  workflowLabel: z.string(),
  /** Historical variant group membership (spec 010, retired): the list shows each run as its own row. */
  groupId: z.string().optional(),
  variant: z.string().optional(),
  pinned: z.boolean().optional(),
  /** The automation that launched this task (hearsay-tools/cezarion#1332), from `automation`
   *  (GitHub-triggered) or `automationTrigger` (scheduled, catch-up or Run now). Absent on every
   *  task no automation launched; the sidebar files the task under Automations when present. */
  automationId: z.string().optional(),
  runner: runRecordSchema.shape.runner,
  removedRunner: runRecordSchema.shape.removedRunner,
  model: z.string().optional(),
  pluginOptions: pluginOptionsSchema.optional(),
  diffStat: diffStatSchema.optional(),
  tokensUsed: z.number(),
  inputTokens: runRecordSchema.shape.inputTokens,
  outputTokens: runRecordSchema.shape.outputTokens,
  currentStepId: z.string().optional(),
  /** The backend of the step `currentStepId` names, when it recorded one — the conversation view
   *  labels a delegated peer by the agent actually running it, which can differ from `runner`. */
  currentStepBackend: runnerSchema.optional(),
  error: z.string().optional(),
  /** Concise 1-line ask, permission, review, or error preview for urgent/failed task rows. */
  statePreview: runStatePreviewSchema.optional(),
  /** The headline of the task's last report (`RunRecord.report`). */
  reportHeadline: storedTaskReportSchema.shape.headline.optional(),
  /** Present while the run's isolated worktree exists — the breadcrumb says "Isolated worktree". */
  worktreePath: z.string().optional(),
  /** Open or submitting Supervisor Cards projected from `RunRecord.cards`. */
  openCards: z.array(supervisorCardSummarySchema).optional(),
  /** Present when a submitted card still owes a lifecycle notice or Continue admission. */
  hasPendingCardDelivery: z.literal(true).optional(),
  /** Present while the run is parked in Pending Finish awaiting its watched PR to merge. */
  pendingFinish: z.literal(true).optional(),
  /** Present while a `running` run also has an open Standing PR Watch armed (independent of `waitingOn`). */
  watchingPrNumber: z.number().int().positive().optional(),
  /** Active plugin task-list filter IDs matched by this run; projected in memory, never persisted. */
  cockpitFilters: z.array(cockpitTaskFilterIdSchema).max(MAX_COCKPIT_TASK_FILTERS).optional(),
  /** Present when at least one active task-list filter predicate failed for this run; projected in memory, never persisted. */
  cockpitFilterUnknown: z.boolean().optional(),
  /** Active plugin task-row labels for this run; projected in memory, never persisted. */
  cockpitRowLabels: z.array(cockpitTaskRowLabelSchema).max(MAX_COCKPIT_TASK_ROW_LABELS).optional(),
});
type RunSummaryShape = z.infer<typeof runSummarySchema>;
/** Named interface so `AppType` serializes `RunSummary` by name rather than expanding every field inline (TS7056). */
export interface RunSummary extends Omit<RunSummaryShape, 'cockpitRowLabels'> {
  cockpitRowLabels?: CockpitTaskRowLabel[] | undefined;
}
export const runSummariesResponseSchema = z.array(runSummarySchema);
export type RunSummariesResponse = z.infer<typeof runSummariesResponseSchema>;

/** The workspace index row: a run summary plus the project it belongs to.
 *
 * `projectId` is the join key, NOT the project name: the registry is already on the client and is
 * authoritative for display names, and duplicating one here would let a renamed project show two
 * different labels in one palette. */
export const runIndexEntrySchema = runSummarySchema.extend({
  /** The registered project this run belongs to. Joins against `GET /projects`. */
  projectId: z.string(),
});
export type RunIndexEntry = z.infer<typeof runIndexEntrySchema>;

/** Keys a summary copies verbatim from the record when the record has them. */
const SUMMARY_OPTIONAL_KEYS = [
  'squawkCode', 'titleSummary', 'titleOrigin', 'hasPendingPermission', 'permissionSince', 'replySince', 'supervisorRunId', 'proposedByRunId', 'finishedAt', 'resultId', 'seenAt',
  'autoResumeAt', 'autoResumeReason', 'branch', 'startedAt', 'pullRequestUrl', 'pullRequests', 'referencedPullRequestUrl', 'prNumber',
  'issueNumber', 'referencedIssueUrl', 'markerRefs', 'costUsd', 'peakRssBytes', 'peakProcCount',
  'groupId', 'variant', 'pinned', 'runner', 'removedRunner', 'model', 'pluginOptions', 'diffStat', 'inputTokens',
  'outputTokens', 'currentStepId', 'error', 'worktreePath',
] as const satisfies readonly (keyof RunSummary & keyof RunRecord)[];

const STATE_PREVIEW_MAX = 240;

function oneLinePreview(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= STATE_PREVIEW_MAX) return collapsed;
  return `${collapsed.slice(0, STATE_PREVIEW_MAX - 1).trimEnd()}…`;
}

/** Derive a concise 1-line preview for urgent (`Needs you`) or failed runs without reading transcripts. */
export function deriveRunStatePreview(
  run: Pick<RunRecord, 'status' | 'archived' | 'hasPendingPermission' | 'waits' | 'doneAccepted' | 'error' | 'autoResumeAt'>,
  waitingOn: WaitingOn | undefined,
): RunStatePreview | undefined {
  if (!run.archived) {
    if (run.hasPendingPermission) return { kind: 'permission', text: 'Permission requested' };
    if (waitingOn?.kind === 'human') {
      const openHuman = (Array.isArray(run.waits) ? run.waits : []).filter(
        (wait): wait is Extract<NonNullable<typeof run.waits>[number], { kind: 'human' }> =>
          Boolean(wait) && typeof wait === 'object' && wait.phase === 'open' && wait.kind === 'human',
      );
      const question = openHuman.find((wait) => Array.isArray(wait.questions) && wait.questions.length > 0)?.questions?.[0]?.question;
      const text = oneLinePreview(question);
      if (text) return { kind: 'ask', text };
      const budget = openHuman.some((wait) => wait.via === 'budget');
      return { kind: 'ask', text: budget ? 'Automatic wakes used up' : 'Waiting for your reply' };
    }
    if (run.status === 'review') {
      const text = oneLinePreview(run.doneAccepted?.summary);
      return { kind: 'review', text: text || 'Ready for review' };
    }
  }
  if (run.status === 'failed' && !isUsageLimitHold(run)) {
    const text = oneLinePreview(run.error);
    if (text) return { kind: 'error', text };
  }
  return undefined;
}

/**
 * The one projection from a run record to its list row (#817). Optional keys are copied only when
 * present, so the wire never carries an `undefined` the schema calls absent; `delegation` goes
 * through the slim structural projection, which strips paths, permissions and receipts; `usage` is
 * the live sample a caller attached, never persisted.
 */
export function toRunSummary(run: RunRecord & { usage?: ProcessUsage | undefined }): RunSummary {
  const summary: Record<string, unknown> = {
    id: run.id,
    title: run.title,
    status: run.status,
    createdAt: run.createdAt,
    archived: run.archived,
    workflow: run.workflow,
    workflowLabel: runWorkflowLabel(run),
    tokensUsed: run.tokensUsed,
  };
  for (const key of SUMMARY_OPTIONAL_KEYS) {
    if (run[key] !== undefined) summary[key] = run[key];
  }
  const currentStepBackend = (run.steps ?? []).find((step) => step.id === run.currentStepId)?.backend;
  if (currentStepBackend !== undefined) summary.currentStepBackend = currentStepBackend;
  if (run.delegation) {
    // Never throw: one malformed record must cost its own row's delegation, not the whole list or
    // the cockpit's stream loop. A delegation that does not parse grants nothing, which is exactly
    // what the persisted quarantine role says.
    summary.delegation = projectDelegationSummary(run.delegation);
  }
  // The parsed slim delegation, not the raw one: a malformed record must not throw here either.
  const waitingOn = computeWaitingOn({ ...run, delegation: withRootLedger(summary.delegation as RunSummary['delegation'], run.delegation) });
  addDecisionPreview(summary, run, waitingOn);
  if (hasResolvedWait(run)) summary.waitWakePending = true;
  if (run.report) summary.reportHeadline = run.report.headline;
  if (run.pendingFinish) summary.pendingFinish = true;
  const watchingPrNumber = runningStandingPrWatchNumber(run);
  if (watchingPrNumber !== undefined) summary.watchingPrNumber = watchingPrNumber;
  if (run.cards?.length) {
    const openCards = run.cards.filter((card) => isOpenCardPhase(card.phase)).map(toSupervisorCardSummary);
    if (openCards.length > 0) summary.openCards = openCards;
    if (hasPendingCardDelivery({ cards: run.cards })) {
      summary.hasPendingCardDelivery = true;
    }
  }
  if (run.usage) summary.usage = run.usage;
  const automationId = automationIdOf(run);
  if (automationId !== undefined) summary.automationId = automationId;
  return summary as unknown as RunSummary;
}

function addDecisionPreview(summary: Record<string, unknown>, run: RunRecord, waitingOn: WaitingOn | undefined): void {
  if (waitingOn) summary.waitingOn = waitingOn;
  if (waitingOn?.kind === 'human' && Array.isArray(run.waits)) {
    if (questionWaits({ waits: run.waits })) summary.hasHumanQuestion = true;
    const human = run.waits.find(wait => wait?.phase === 'open' && wait.kind === 'human'
      && (!waitingOn.shown || wait.askSeq !== undefined));
    if (typeof human?.registeredAt === 'string' && human.registeredAt) summary.humanWaitSince = human.registeredAt;
  }
  const statePreview = deriveRunStatePreview(run, waitingOn);
  if (statePreview) summary.statePreview = statePreview;
}

/** The automation that launched a run, from either origin field (hearsay-tools/cezarion#1332).
 *  Only the recorded origin counts: `autonomous`, the title and whether the definition still
 *  exists say nothing about who started a task. */
export function automationIdOf(run: Pick<RunRecord, 'automation' | 'automationTrigger'>): string | undefined {
  return run.automation?.automationId ?? run.automationTrigger?.automationId;
}

/** Whether a list row is an automation-created task: the sidebar's origin filter and its
 *  scoped "Archive all" read this, on the cockpit and in the store. */
export function isAutomationTask(run: { automationId?: string | undefined }): boolean {
  return run.automationId !== undefined;
}

/**
 * `GET /workspace/runs-index`.
 *
 * `truncated` is not decoration: the index caps each project's contribution, and a capped list
 * that says nothing reads as "your task is not here" when the honest answer is "not in the
 * newest N". Naming the projects that hit the cap is what lets a consumer say so.
 */
/**
 * Everything the SERVER already knew about the references its rows carry, per project — the
 * statuses that would otherwise cost a second round trip a beat after the table paints.
 *
 * Read from cache only: this never asks the forge, so a cold entry is simply absent and
 * `GET /github/ref-status` stays the route that actually goes and looks. That makes it free, and
 * being free is what lets it be a superset — the server looks up every number a run mentions
 * rather than re-deriving which one the cockpit will display (#407, #526 live client-side, and
 * duplicating that rule is how the two would drift).
 */
export const referenceStatusesByProjectSchema = z.record(z.string(), z.object({
  /** Missing means unknown, while an empty list means no known conflicts. */
  conflicts: z.array(z.number()).optional(),
  prs: z.record(z.number(), referenceStatusSchema),
  issues: z.record(z.number(), referenceStatusSchema),
}));

/**
 * `GET /run-summaries?archived=` (#864). `all` (the default) is every run, as the route has always
 * answered — an older `cez task list --all` keeps getting every row. `recent` is the window the
 * cockpit reads: every unarchived run, plus the newest archived root runs.
 */
export const runSummariesQuerySchema = z.object({
  archived: z.enum(['recent', 'all']).optional(),
});
export type RunSummariesQuery = z.infer<typeof runSummariesQuerySchema>;

/** `GET /run-summaries/archived` (#864): one page of archived root runs, newest first. */
export const archivedRunsQuerySchema = z.object({
  /** `nextCursor` from the previous page. Opaque: a malformed one answers 400. */
  before: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(ARCHIVED_RUNS_PAGE_MAX).optional(),
  /** Only runs that match (`matchesRunSearch`): title, id, branch, workflow, PR or issue. */
  q: z.string().optional(),
});
export type ArchivedRunsQuery = z.infer<typeof archivedRunsQuerySchema>;

export const archivedRunsResponseSchema = z.object({
  runs: z.array(runSummarySchema),
  /** The `before` of the next page, or null on the last one. */
  nextCursor: z.string().nullable(),
  /** How many archived root runs match, across every page. */
  total: z.number().int().nonnegative(),
});
export type ArchivedRunsResponse = z.infer<typeof archivedRunsResponseSchema>;

/** The most matches `GET /workspace/runs-search` answers per project (#864), and its default. */
export const RUNS_SEARCH_PER_PROJECT_MAX = 50;

/** `GET /workspace/runs-search` (#864): ⌘K's reach past each project's run-list window. */
export const runsSearchQuerySchema = z.object({
  /** Every whitespace-separated token must match (`matchesRunSearch`). At least two characters:
   *  one matches nearly every run. */
  q: z.string().trim().min(2),
  limit: z.coerce.number().int().min(1).max(RUNS_SEARCH_PER_PROJECT_MAX).optional(),
});
export type RunsSearchQuery = z.infer<typeof runsSearchQuerySchema>;

export const runsSearchResponseSchema = z.object({
  /** Root runs, archived or not, newest first across every registered project. */
  runs: z.array(runIndexEntrySchema),
  /** Ids of the projects that had more matches than `limit`. */
  truncated: z.array(z.string()),
});
export type RunsSearchResponse = z.infer<typeof runsSearchResponseSchema>;

// ---- mutation responses ------------------------------------------------------------------

/** `POST /runs` (201) — the stored record, before any process usage sample exists. */
export const createRunResponseSchema = runRecordSchema;
export type CreateRunResponse = z.infer<typeof createRunResponseSchema>;

export * from './run-git.ts';

// ---- request bodies ----------------------------------------------------------------------
//
// Request types are `z.input`, not `z.infer`: a caller writes what the schema ACCEPTS, and the
// defaults/transforms below (`text`, `images`, `systemPrompt`) mean the parsed output is not the
// same shape. `z.infer` here would demand keys the server fills in for you.

/**
 * One inline attachment, base64 — ≤4 per request, 7,000,000 encoded characters each.
 *
 * An image rides along as a block the model can view; a file (#950) is written to the run's
 * attachment folder and reaches the agent as a PATH only, which is the form its file tools want,
 * the only form that survives the codex/opencode backends (they drop image blocks before the
 * model sees them), and the one that keeps a multi-megabyte PDF out of the prompt bounds.
 */
export const attachmentFileParamSchema = z.object({
  id: z.string().min(1),
  file: z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/).refine((name) => !name.includes('..')),
});
export type AttachmentFileParam = z.infer<typeof attachmentFileParamSchema>;

/**
 * `POST /runs`. Exactly one of `workflow` / `steps` — the server rejects both or neither.
 *
 * Every bound here is the server's own (#429): an unbounded body must never reach a spawned
 * process, so a client that validates before sending gets the same answer the route would give.
 */
export const createRunInputSchema = createRunInputBaseSchema
  .extend({
    steps: z.array(workflowStepDefSchema.safeExtend({ skillPath: z.string().min(1).optional() })).min(1).max(8).optional(),
    /** Idempotent start (#504): a retry with the same id and payload answers `200` with the run
     *  the first request created; a different payload answers `409`. Scoped to the project. Not
     *  on the base schema, so an automation's task definition cannot carry one. */
    clientRequestId: z.string().uuid().optional(),
    /** Only manual starts carry plugin choices. Hash the request, not the mutable run. */
    pluginOptions: startPluginOptionsSchema.optional(),
    /** Operator starts only: a worker takes the policy of the task that starts it (ADR 0090). */
    executionPolicy: startExecutionPolicySchema.optional(),
    /** Workspace mode for task-actor and operator starts (spec 2026-12-03-task-actors Decision 1). */
    workspace: z.enum(['owned', 'shared', 'project']).optional(),
    /** Baseline ref for an `owned` task-actor start (default `parent-head`). */
    baseline: z.string().trim().min(1).max(256).optional(),
    /** Bounded context text and artifact references for a task-actor start. */
    context: workerContextSchema.optional(),
  })
  .refine(
    (b) => Boolean(b.workflow) !== Boolean(b.steps),
    { message: 'provide either "workflow" or "steps", not both' },
  )
  .refine(
    (b) => b.task.length + (b.context?.text?.length ?? 0) <= 100_000,
    { message: 'task and context text must be at most 100000 characters', path: ['context'] },
  );
export type CreateRunInput = z.input<typeof createRunInputSchema>;

/**
 * `PATCH /runs/:id` (#389). `title` is trimmed server-side, 1–300 chars, and the edit sets both
 * `title` and `titleSummary` so it wins over any auto-summary. `task` (#472) is the initial
 * prompt, editable only while the run is still queued — any other status answers
 * `409 run already started`, and the folded total across the task and its stack bounds it again.
 */
export const patchRunInputSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  task: z.string().trim().min(1).max(100_000).optional(),
  ...completionControlsShape, ...taskAccessShape, ...wakeLimitShape,
});
export type PatchRunInput = z.input<typeof patchRunInputSchema>;

export {
  messageInputSchema,
  pinRunInputSchema,
  type MessageInput,
  type PinRunInput,
} from './run-requests.ts';

/** A transcript lookup never assigns a code. A retired address reveals no former title or id. */
export const squawkLookupRequestSchema = z.object({ codes: z.array(squawkCodeSchema).max(100) }).strict();
const assignment = { squawkCode: squawkCodeSchema, squawkCodeAssignedAt: z.string() };
export const squawkLookupResponseSchema = z.array(z.union([
  runSummarySchema.extend(assignment),
  z.object({ ...assignment, deleted: z.literal(true) }),
]));
export type SquawkLookupResponse = z.infer<typeof squawkLookupResponseSchema>;
