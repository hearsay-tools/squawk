import { z } from 'zod';
import { runAddressSchema, conversationStateSchema, requestOutcomeSchema } from './conversations.ts';
import { effortFieldSchema } from './effort.ts';
import { runStatusSchema } from './run-status.ts';
import { runnerSchema } from './runner.ts';
import { workerOutcomeSchema, workerWaitModeSchema } from './worker-outcome.ts';
import { modelChoicesSchema } from './model-choices.ts';
import { commitShaSchema } from './task-workspace.ts';

export { agentInputSchema, inboxClaimSchema, type AgentInput, type InboxClaim } from './agent-input.ts';
export { workerOutcomeSchema, workerWaitModeSchema, type WorkerOutcome } from './worker-outcome.ts';

/** Owned workers (spec 2026-09-06). No import from runs: runs embeds this metadata. */
export const workerOperationSchema = z.enum(['spawn', 'inspect', 'steer', 'stop', 'destroy', 'diff', 'wait']);
export type WorkerOperation = z.infer<typeof workerOperationSchema>;

const requestHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
/** 1–32 unique ids; the worker wait entry and `squawk_wait` reuse it for worker and request ids. */
export const workerIdsSchema = z.array(z.uuid()).min(1).max(32)
  .refine(ids => new Set(ids).size === ids.length);
const runAddressesSchema = z.array(runAddressSchema).min(1).max(32)
  .refine(ids => new Set(ids).size === ids.length);
const permissionsSchema = z.array(workerOperationSchema).max(7)
  .refine(operations => new Set(operations).size === operations.length);
const remainingSchema = z.array(z.enum(['process', 'worktree', 'branch'])).max(3)
  .refine(resources => new Set(resources).size === resources.length);
const errorSchema = z.string().max(2_000);

/** A worker's own worktree and branch, forked from the baseline commit. */
export const ownedWorkspaceSchema = z.object({
  ownerRunId: z.uuid(),
  resourceId: z.uuid(),
  kind: z.literal('owned-isolated'),
  /** Canonical creation path and original branch, never inferred from execution cwd. */
  path: z.string().min(1),
  branch: z.string().min(1),
  baselineSha: commitShaSchema,
}).strict();
export type OwnedWorkerWorkspace = z.infer<typeof ownedWorkspaceSchema>;
/** Another run's directory, which the worker works in. It has no worktree and no branch of its own. */
export const sharedWorkspaceSchema = z.object({
  ownerRunId: z.uuid(),
  resourceId: z.uuid(),
  kind: z.literal('shared'),
  /** The host run's directory when the worker was spawned. */
  path: z.string().min(1),
  /** The run whose directory `path` is. */
  hostRunId: z.uuid(),
  /** The host directory's HEAD when the worker was spawned. */
  baselineSha: commitShaSchema,
}).strict();
export type SharedWorkerWorkspace = z.infer<typeof sharedWorkspaceSchema>;
export const workerWorkspaceSchema = z.discriminatedUnion('kind', [ownedWorkspaceSchema, sharedWorkspaceSchema]);
export type WorkerWorkspace = z.infer<typeof workerWorkspaceSchema>;

/** Whether a worker of each kind owns the directory it works in. An owner has its own branch,
 *  autosave commits, worktree setup and teardown commands, agent-config seeding, preview, publish
 *  and removal. A worker that owns none works in its host's directory and gets none of them. */
const OWNS_DIRECTORY: Readonly<Record<WorkerWorkspace['kind'], boolean>> = { 'owned-isolated': true, shared: false };
export function ownsDirectory(workspace: WorkerWorkspace): workspace is OwnedWorkerWorkspace {
  return OWNS_DIRECTORY[workspace.kind];
}
/** The workspace of a worker that owns its directory. Throws for one that does not. */
export function ownedWorkspace(workspace: WorkerWorkspace): OwnedWorkerWorkspace {
  if (!ownsDirectory(workspace)) throw new Error('The workspace owns no worktree');
  return workspace;
}
/** The text every refused directory action of such a worker starts with. */
export const SHARED_WORKSPACE_REFUSAL = 'this worker runs in its parent\'s worktree';

/** Maximum nesting of a project-configured spawn grant chain: 3 grant levels = 3 delegation hops = 4 task layers (Root -> L1 -> L2 -> L3). */
export const SPAWN_GRANT_MAX_DEPTH = 3;

const spawnGrantKindsSchema = z.array(z.enum(['owned-isolated', 'shared'])).max(2).refine(kinds => new Set(kinds).size === kinds.length);
const spawnGrantLiveSchema = z.number().int().min(0).max(32);

/**
 * What a task may spawn: the workspace kinds it may start, how many outstanding workers it may
 * have itself, and the grant each worker it starts gets. No `children` means its workers may spawn
 * nothing. Absent on a stored record, the grant is the default of the record's role.
 */
export const spawnGrantSchema = z.strictObject({
  kinds: spawnGrantKindsSchema,
  live: spawnGrantLiveSchema,
  get children() { return spawnGrantSchema.optional(); },
});
export type SpawnGrant = z.infer<typeof spawnGrantSchema>;

/** Finite 3-hop (4 task-layer: Root -> L1 -> L2 -> L3) spawn grant schema for `.ai/squawk/config.json` and `/config` API. */
const spawnGrantHop3Schema = z.strictObject({ kinds: spawnGrantKindsSchema, live: spawnGrantLiveSchema });
const spawnGrantHop2Schema = z.strictObject({ kinds: spawnGrantKindsSchema, live: spawnGrantLiveSchema, children: spawnGrantHop3Schema.optional() });
export const configuredSpawnGrantSchema = z.strictObject({
  kinds: spawnGrantKindsSchema,
  live: spawnGrantLiveSchema,
  children: spawnGrantHop2Schema.optional(),
});
export type ConfiguredSpawnGrant = z.infer<typeof configuredSpawnGrantSchema>;

/** Built-in root spawn grant when a project config sets none: isolated/shared up to 32, children get 1 shared. */
export const DEFAULT_ROOT_SPAWN_GRANT: ConfiguredSpawnGrant = {
  kinds: ['owned-isolated', 'shared'],
  live: 32,
  children: { kinds: ['shared'], live: 1 },
};

/** Count the number of grant levels (delegation hops) in a spawn grant chain (1 = Root->L1, 2 = Root->L1->L2, 3 = Root->L1->L2->L3). */
export function spawnGrantDepth(grant: SpawnGrant): number {
  let depth = 1;
  let current = grant.children;
  while (current !== undefined) {
    depth += 1;
    current = current.children;
  }
  return depth;
}

export const workerWaitSchema = z.object({
  id: z.uuid(),
  workerIds: z.array(z.uuid()).max(32).refine(ids => new Set(ids).size === ids.length),
  requestIds: z.array(z.uuid()).min(1).max(32).optional(),
  requestOutcomes: z.array(requestOutcomeSchema).max(32).optional(),
  deadline: z.iso.datetime(),
  mode: workerWaitModeSchema.optional(),
  revisions: z.array(z.object({ workerId: z.uuid(), revision: z.number().int().nonnegative() }).strict()).max(32).optional(),
  reason: z.enum(['outcome', 'timeout', 'cancelled', 'message']).optional(),
  phase: z.enum(['registered', 'parked', 'wake-pending']),
  outcomes: z.array(workerOutcomeSchema).max(32),
  wakeId: z.uuid().optional(),
}).strict();
export type WorkerWait = z.infer<typeof workerWaitSchema>;

/** Squawk's completion wait as inspection and the relationships view show it: the `WorkerWait`
 *  projection without a deadline, which that wait does not have, and the `via` that names it.
 *  `WorkerWait` keeps requiring a deadline (hearsay-tools/cezarion#1301). */
export const workerCompletionWaitSchema = workerWaitSchema.omit({ deadline: true, requestIds: true, requestOutcomes: true })
  .extend({ via: z.literal('completion') }).strict();
export type WorkerCompletionWait = z.infer<typeof workerCompletionWaitSchema>;

/** Automatic retries of a pending destroy (hearsay-tools/cezarion#879): how many scheduled
 * attempts ran since the last explicit request, when the next one is due, and whether they
 * reached the hourly cap with nothing changing, which the cockpit shows as needing attention.
 * Absent until the first automatic attempt; a manual destroy clears it. Stored on the run record
 * (`destroyRetry`), never inside the strict worker delegation, so an older Squawk strips it instead
 * of quarantining the worker; the API shows it as the worker's `destroy.retry`. */
export const workerDestroyRetrySchema = z.object({
  attempts: z.number().int().positive(),
  nextAt: z.iso.datetime(),
  needsAttention: z.literal(true).optional(),
}).strict();
export type WorkerDestroyRetry = z.infer<typeof workerDestroyRetrySchema>;

export const workerDestroySchema = z.object({
  requestedAt: z.iso.datetime(),
  phase: z.enum(['requested', 'terminating', 'cleaning', 'complete', 'incomplete']),
  remaining: remainingSchema,
  error: errorSchema.optional(),
  /** An explicit attempt of this destroy allowed it to delete uncommitted changes and unlanded
   * commits, so every later attempt, automatic or explicit, may too (hearsay-tools/squawk#3553). */
  discardWork: z.literal(true).optional(),
}).strict();
export type WorkerDestroy = z.infer<typeof workerDestroySchema>;
/** A worker's destroy as inspection and relationships show it: the stored phase, plus its retry state. */
export const workerDestroyViewSchema = workerDestroySchema.extend({ retry: workerDestroyRetrySchema.optional() }).strict();
export type WorkerDestroyView = z.infer<typeof workerDestroyViewSchema>;

export const workerCreationReceiptSchema = z.object({
  requestId: z.uuid(),
  workerId: z.uuid(),
  /** Hash of the original normalized spawn request, NOT the resolved commit or inherited settings. */
  requestHash: requestHashSchema,
  /** The task that started the worker. Absent: the task that holds this receipt. A request ID is
   *  unique among the receipts of one supervisor. */
  supervisorRunId: z.uuid().optional(),
  deletion: z.object({ phase: z.enum(['pending', 'complete']), revision: z.number().int().nonnegative(), resourceId: z.uuid(), generation: z.uuid() }).strict().optional(),
}).strict();

export const workerBackendSchema = runnerSchema;
const relativeInputPath = z.string().min(1).max(4096).refine(path =>
  !/[\\\u0000-\u001f\u007f:]/.test(path) && !path.startsWith('/') &&
  path.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'));
/**
 * Why a `parent-file` path may never be attached, or undefined. An attached `.gitignore` would
 * rewrite the worker worktree's ignore rules and could re-include another attachment, which its
 * diff and autosave would then carry (hearsay-tools/cezarion#1149). The schema and the server share it.
 */
export function parentFileRefusal(path: string): string | undefined {
  return path.split('/').at(-1)?.toLowerCase() === '.gitignore'
    ? `--attach cannot attach a .gitignore: ${path}; ignore rules must come from the baseline` : undefined;
}
export const workerContextReferenceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('baseline-file'), path: relativeInputPath }).strict(),
  z.object({ kind: z.literal('parent-attachment'), id: z.string().min(1).max(255).regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/).refine(id => !id.includes('..')) }).strict(),
  /** A git-ignored file in the parent's own worktree, relative to its root (`cez worker spawn --attach`, hearsay-tools/cezarion#1149). */
  z.object({ kind: z.literal('parent-file'), path: relativeInputPath }).strict().superRefine(({ path }, ctx) => {
    const message = parentFileRefusal(path);
    if (message) ctx.addIssue({ code: 'custom', path: ['path'], message });
  }),
]);
export type WorkerContextReference = z.infer<typeof workerContextReferenceSchema>;
export const workerContextSchema = z.object({
  text: z.string().max(100_000).optional(),
  artifacts: z.array(workerContextReferenceSchema).max(32).optional(),
}).strict().superRefine(({ artifacts = [] }, ctx) => {
  const seen = new Set<string>();
  for (const [index, artifact] of artifacts.entries()) {
    if (artifact.kind !== 'parent-file') continue;
    if (seen.has(artifact.path)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['artifacts', index, 'path'], message: `duplicate --attach path: ${artifact.path}` });
    seen.add(artifact.path);
  }
});
export const workerInputSchema = z.object({
  source: workerContextReferenceSchema,
  path: z.string().min(1).max(8192),
  /** Parent attachment and parent file: SHA-256 of copied bytes. Baseline file: SHA-256 of the pinned Git blob ID
   * (the lowercase hexadecimal ID as UTF-8 text), not of file contents. Interpret by source.kind. */
  sha256: requestHashSchema,
  bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict();
export type WorkerInput = z.infer<typeof workerInputSchema>;
export const workerInputRecipeSchema = z.object({
  text: z.string().max(100_000).optional(),
  inputs: z.array(workerInputSchema).max(32),
}).strict();
export type WorkerInputRecipe = z.infer<typeof workerInputRecipeSchema>;

/** Bounded result evidence; unavailable identifiers never promise retained bytes. */
const unavailableEvidenceSchema = z.object({ state: z.literal('unavailable'), reason: z.enum(['no-assistant-output', 'missing', 'unreadable', 'unverified', 'unsupported']), detail: errorSchema.optional() }).strict();
const deletedEvidenceSchema = z.object({ state: z.literal('deleted'), reason: z.literal('missing') }).strict();
const executionOutcomeSchema = z.enum(['running', 'review-ready', 'completed', 'failed', 'cancelled']);
const workerArtifactSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('available'), id: z.string().max(255), path: z.string().max(8192) }).strict(),
  unavailableEvidenceSchema.extend({ id: z.string().max(255), path: z.string().max(8192) }),
  deletedEvidenceSchema.extend({ id: z.string().max(255), path: z.string().max(8192) }),
]);
const workspaceStateSchema = z.enum(['available', 'unavailable', 'deleted']);
/** How many changed paths a change report names. */
export const WORKER_CHANGED_PATHS_CAP = 100;
/**
 * Whether the host directory of a shared worker changed between the worker's first session start
 * and its last settlement; a worker that still runs is compared with the directory as it is.
 * The report covers HEAD, the checked-out branch, the index, tracked changes and untracked files;
 * ignored files are out. It does not say who made a change.
 */
export const workerChangeReportSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('unchanged') }).strict(),
  z.object({
    state: z.literal('changed'),
    paths: z.array(z.string().max(8192)).max(WORKER_CHANGED_PATHS_CAP),
    /** More paths changed than `paths` names. */
    truncated: z.boolean(),
    headMoved: z.boolean(), branchMoved: z.boolean(), indexMoved: z.boolean(),
  }).strict(),
  z.object({ state: z.literal('unavailable'), reason: errorSchema }).strict(),
]);
export type WorkerChangeReport = z.infer<typeof workerChangeReportSchema>;
export const workerCollectedResultSchema = z.object({
  workerId: z.uuid(), parentRunId: z.uuid(), revision: z.number().int().nonnegative(), observedAt: z.iso.datetime(),
  status: runStatusSchema,
  outcome: z.enum(['running', 'review-ready', 'completed', 'failed', 'cancelled', 'destroyed']),
  lastExecutionOutcome: executionOutcomeSchema, partial: z.boolean(), settled: z.boolean(), error: errorSchema.optional(),
  backend: workerBackendSchema.optional(), model: z.string().max(512).optional(), baselineSha: commitShaSchema,
  workspace: z.discriminatedUnion('kind', [
    ownedWorkspaceSchema.extend({ state: workspaceStateSchema.optional() }),
    sharedWorkspaceSchema.extend({ state: workspaceStateSchema.optional() }),
  ]),
  cleanup: z.enum(['retained', 'requested', 'terminating', 'cleaning', 'complete', 'incomplete']),
  summary: z.discriminatedUnion('state', [
    // `failure`: the worker failed, and the text names the runner's failure reason (hearsay-tools/squawk#3337).
    // `totalLines`: how many lines the full message has. `fullCommand`, set when `truncated`: the
    // `worker summary` command that reads the full message by line ranges (hearsay-tools/squawk#4556).
    z.object({ state: z.literal('available'), text: z.string().min(1).max(4000), source: z.enum(['assistant', 'failure']), seq: z.number().int().nonnegative(), truncated: z.boolean(),
      totalLines: z.number().int().positive().optional(), fullCommand: z.string().min(1).max(512).optional() }).strict(),
    unavailableEvidenceSchema, deletedEvidenceSchema,
  ]),
  head: z.discriminatedUnion('state', [
    z.object({ state: z.literal('available'), sha: commitShaSchema }).strict(),
    unavailableEvidenceSchema.extend({ sha: commitShaSchema.optional() }), deletedEvidenceSchema.extend({ sha: commitShaSchema.optional() }),
  ]),
  diff: z.discriminatedUnion('state', [
    // path addresses a workerResultFileSchema JSON document; its diffSnapshot field contains the patch.
    z.object({ state: z.literal('available'), snapshotId: z.uuid(), path: z.string().min(1).max(8192), truncated: z.boolean() }).strict(),
    unavailableEvidenceSchema, deletedEvidenceSchema,
  ]),
  /** Present for a worker that works in its host's directory. */
  changes: workerChangeReportSchema.optional(),
  artifacts: z.discriminatedUnion('state', [
    z.object({ state: z.literal('available'), items: z.array(workerArtifactSchema).max(32), truncated: z.boolean() }).strict(),
    unavailableEvidenceSchema, deletedEvidenceSchema,
  ]),
}).strict();
export type WorkerCollectedResult = z.infer<typeof workerCollectedResultSchema>;
export const workerResultFileSchema = z.object({ result: workerCollectedResultSchema, diffSnapshot: z.string().max(400_000).optional() }).strict();
export const workerResultReferenceSchema = z.object({
  workerId: z.uuid(), revision: z.number().int().nonnegative(), snapshotId: z.uuid(), observedAt: z.iso.datetime(),
  lastExecutionOutcome: executionOutcomeSchema,
  previous: z.object({ revision: z.number().int().nonnegative(), observedAt: z.iso.datetime(), lastExecutionOutcome: executionOutcomeSchema }).strict().optional(),
}).strict();

export const delegationStateSchema = z.discriminatedUnion('role', [
  z.object({
    role: z.literal('root'),
    conversation: conversationStateSchema.optional(),
    permissions: permissionsSchema,
    spawnGrant: spawnGrantSchema.optional(),
    // #816: bounded by the creation ceiling (WORKER_CREATION_LIMIT), not by capacity.
    receipts: z.array(workerCreationReceiptSchema).max(1_024).refine(receipts =>
      new Set(receipts.map(receipt => `${receipt.supervisorRunId ?? ''} ${receipt.requestId}`)).size === receipts.length &&
      new Set(receipts.map(receipt => receipt.workerId)).size === receipts.length),
    // `wait`, `lastWait` and `completion` are the old worker-wait engine's, never written since
    // hearsay-tools/cezarion#1301: every worker wait is a list entry. Kept optional so old rows
    // parse; the store reads them into the list on open (store schemas 6 and 7).
    wait: workerWaitSchema.optional(),
    lastWait: workerWaitSchema.optional(),
    results: z.array(workerResultReferenceSchema).max(1_024).refine(results => new Set(results.map(result => result.workerId)).size === results.length).optional(),
    finishRequestedAt: z.iso.datetime().optional(),
    historyDeletion: z.literal('pending').optional(),
    completion: z.object({ phase: z.enum(['waiting', 'attention']), waitId: z.uuid().optional() }).strict().optional(),
  }).strict(),
  z.object({
    role: z.literal('worker'),
    // Never written since hearsay-tools/cezarion#1301, as for a root; kept so old rows parse.
    wait: workerWaitSchema.optional(),
    lastWait: workerWaitSchema.optional(),
    permissions: permissionsSchema,
    spawnGrant: spawnGrantSchema.optional(),
    /** The task that holds the family's receipts and its conversation ledger. */
    parentRunId: z.uuid(),
    /** The task that started this worker and supervises it. Absent: `parentRunId`. */
    supervisorRunId: z.uuid().optional(),
    workspace: workerWorkspaceSchema,
    destroy: workerDestroySchema.optional(),
    context: workerInputRecipeSchema.optional(),
    executionRevision: z.number().int().nonnegative().optional(),
    executionStartSeq: z.number().int().nonnegative().optional(),
  }).strict(),
  // A persisted quarantine is distinct from absent legacy metadata and grants no authority.
  z.object({ role: z.literal('invalid') }).strict(),
]);
export type DelegationState = z.infer<typeof delegationStateSchema>;

/** Whether a task with this record can have workers to list: the task that holds the family's
 *  receipts, and a worker that holds a spawn grant. The cockpit's Workers section, its verdict and
 *  the completion wait's view all ask this. */
export function listsWorkers(delegation: Pick<DelegationState, 'role'> & { spawnGrant?: SpawnGrant | undefined } | null | undefined): boolean {
  return delegation?.role === 'root' || (delegation?.role === 'worker' && !!delegation.spawnGrant?.kinds.length);
}

/** Slim list/palette projection. Never copies resource paths, permissions or receipts. */
export const runDelegationSummarySchema = z.discriminatedUnion('role', [
  delegationStateSchema.options[0].pick({ role: true }).strip().extend({
    // The awaited worker ids and which of them reported (ids only) keep a list's counted label,
    // "waiting on 2 workers" (#617), now that lists read summaries instead of records (#817).
    wait: workerWaitSchema.pick({ phase: true, requestIds: true, workerIds: true }).partial({ workerIds: true }).strip().extend({
      outcomes: z.array(workerOutcomeSchema.pick({ workerId: true }).strip()).max(32).optional(),
    }).optional(),
  }),
  // `parentRunId` is the one worker field a list needs: the sidebar lights the parent's row for
  // a worker URL, and `cez task list` hides workers by it (#817). `supervisorRunId` names the
  // worker whose Workers section lists this one. Never paths or permissions.
  delegationStateSchema.options[1].pick({ role: true, parentRunId: true, supervisorRunId: true }).strip().extend({
    wait: workerWaitSchema.pick({ phase: true, requestIds: true }).strip().optional(),
  }),
  delegationStateSchema.options[2].strip(),
]);
export type RunDelegationSummary = z.infer<typeof runDelegationSummarySchema>;

// Keep this projection equivalent to runDelegationSummarySchema. Unknown fields are stripped;
// only the slim fields are validated, never the full permissions/receipts/workspace payload.
function summaryObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SUMMARY_UUID = z.regexes.uuid();

function summaryUuid(value: unknown): value is string {
  return typeof value === 'string' && SUMMARY_UUID.test(value);
}

function summaryIds(value: unknown, minimum: number, unique: boolean): value is string[] {
  return Array.isArray(value) && value.length >= minimum && value.length <= 32 &&
    Array.from(value).every(summaryUuid) && (!unique || new Set(value).size === value.length);
}

function projectSummaryOutcomes(value: unknown): { workerId: string }[] | null {
  if (!Array.isArray(value) || value.length > 32) return null;
  const outcomes = [];
  for (const outcome of value) {
    if (!summaryObject(outcome) || !summaryUuid(outcome.workerId)) return null;
    outcomes.push({ workerId: outcome.workerId });
  }
  return outcomes;
}

function projectSummaryWait(value: unknown, root: boolean): Record<string, unknown> | null {
  if (!summaryObject(value)) return null;
  if (value.phase !== 'registered' && value.phase !== 'parked' && value.phase !== 'wake-pending') return null;
  const wait: Record<string, unknown> = { phase: value.phase };
  if (value.requestIds !== undefined && !summaryIds(value.requestIds, 1, false)) return null;
  if ('requestIds' in value) wait.requestIds = value.requestIds === undefined ? undefined : [...value.requestIds as string[]];
  if (!root) return wait;
  if (value.workerIds !== undefined && !summaryIds(value.workerIds, 0, true)) return null;
  if ('workerIds' in value) wait.workerIds = value.workerIds === undefined ? undefined : [...value.workerIds as string[]];
  if (value.outcomes !== undefined) {
    const outcomes = projectSummaryOutcomes(value.outcomes);
    if (!outcomes) return null;
    wait.outcomes = outcomes;
  } else if ('outcomes' in value) wait.outcomes = undefined;
  return wait;
}

export function projectDelegationSummary(value: unknown): RunDelegationSummary {
  const invalid = { role: 'invalid' } as const;
  if (!summaryObject(value)) return invalid;
  if (value.role === 'invalid') return invalid;
  if (value.role !== 'root' && value.role !== 'worker') return invalid;
  const out: Record<string, unknown> = { role: value.role };
  if (value.role === 'worker') {
    if (!summaryUuid(value.parentRunId)) return invalid;
    out.parentRunId = value.parentRunId;
    if (value.supervisorRunId !== undefined && !summaryUuid(value.supervisorRunId)) return invalid;
    if ('supervisorRunId' in value) out.supervisorRunId = value.supervisorRunId;
  }
  if (value.wait !== undefined) {
    const wait = projectSummaryWait(value.wait, value.role === 'root');
    if (!wait) return invalid;
    out.wait = wait;
  } else if ('wait' in value) out.wait = undefined;
  return out as RunDelegationSummary;
}

/** What `--workspace` takes, and the stored kind each choice plans. */
export const WORKSPACE_CHOICES = { isolated: 'owned-isolated', shared: 'shared' } as const satisfies Record<string, WorkerWorkspace['kind']>;
export const workerWorkspaceChoiceSchema = z.enum(['isolated', 'shared']);
/** `parent-head` names what a shared worker already runs at, so it is accepted; any other ref is refused. */
export const SHARED_BASELINE = 'parent-head';
export const SHARED_BASELINE_REFUSAL = '--baseline cannot be used with --workspace shared: a shared worker runs at its parent\'s HEAD; leave --baseline out or pass parent-head';
export const ISOLATED_BASELINE_REFUSAL = '--baseline is required for an isolated workspace';
export const SHARED_ATTACH_REFUSAL = '--attach cannot be used with --workspace shared: the worker runs in your worktree, so the file is already there';
/** Why a spawn into a shared workspace is refused, or undefined. The schema accepts the request, so
 *  the service and the CLI answer with these words instead of a generic validation error. */
export function sharedSpawnRefusal(request: { workspace?: string | undefined; baseline?: string | undefined; context?: { artifacts?: ReadonlyArray<{ kind: string }> | undefined } | undefined }): string | undefined {
  if (request.workspace !== 'shared') return undefined;
  if (request.baseline !== undefined && request.baseline !== SHARED_BASELINE) return SHARED_BASELINE_REFUSAL;
  return request.context?.artifacts?.some(artifact => artifact.kind === 'parent-file') ? SHARED_ATTACH_REFUSAL : undefined;
}
export const workerSpawnRequestSchema = z.object({
  task: z.string().min(1).max(100_000),
  /** Required for an isolated workspace. A shared one runs at its host's HEAD: only `parent-head` is accepted.
   *  The service decides, since an absent `workspace` depends on the caller's grant. */
  baseline: z.string().min(1).max(1_024).optional(),
  /** Absent: the first kind the caller's spawn grant allows. */
  workspace: workerWorkspaceChoiceSchema.optional(),
  requestId: z.uuid(),
  context: workerContextSchema.optional(),
  backend: workerBackendSchema.optional(),
  model: z.string().trim().min(1).max(512).optional(),
  effort: effortFieldSchema,
  /** Catalog workflow name (built-in quick-task or `.ai/cezar/workflows/*.yaml`, #451). Absent with no skill means quick-task. */
  workflow: z.string().trim().min(1).max(200).optional(),
  /** Discovered skill to run as a one-step task, mutually exclusive with workflow (#778). */
  skill: z.string().trim().min(1).max(200).optional(),
}).strict().refine(request => request.skill === undefined || request.workflow === undefined, { message: '--skill and --workflow cannot be used together' })
  .refine(request => request.task.length + (request.context?.text?.length ?? 0) <= 100_000, { message: 'Combined task and context exceed 100000 characters' });
export type WorkerSpawnRequest = z.infer<typeof workerSpawnRequestSchema>;

export const workerSteerRequestSchema = z.object({
  text: z.string().max(100_000).refine(text => text.trim().length > 0),
}).strict();
export type WorkerSteerRequest = z.infer<typeof workerSteerRequestSchema>;

export const workerWaitRequestSchema = z.object({
  workerIds: workerIdsSchema,
  timeoutSeconds: z.number().int().min(1).max(7200).default(600),
  mode: workerWaitModeSchema.optional(),
}).strict().refine(request => request.mode !== 'one' || request.workerIds.length === 1, { message: 'one mode requires exactly one worker' });
export const workerWaitAddressSchema = workerWaitRequestSchema.safeExtend({ workerIds: runAddressesSchema });
export type WorkerWaitRequest = z.infer<typeof workerWaitRequestSchema>;


export const workerHoldSchema = z.object({
  reason: z.enum(['usage-limit', 'provider-error']),
  resumeAt: z.iso.datetime(),
  attempts: z.number().int().min(0).optional(),
  error: z.string().max(2_000).optional(),
}).strict();
export type WorkerHold = z.infer<typeof workerHoldSchema>;

export const workerInspectionSchema = z.object({
  workerId: z.uuid(),
  settled: z.boolean(),
  /** The task that holds the family's receipts. */
  parentRunId: z.uuid(),
  /** The worker that supervises this one. Absent: `parentRunId` supervises it. */
  supervisorRunId: z.uuid().optional(),
  status: z.enum(['queued', 'running', 'waiting', ...workerOutcomeSchema.shape.status.options]),
  currentStepId: z.string().optional(),
  workspace: workerWorkspaceSchema,
  backend: workerBackendSchema.optional(),
  model: z.string().max(512).optional(),
  effort: effortFieldSchema,
  hold: workerHoldSchema.optional(),
  inputs: z.array(workerInputSchema).max(32).optional(),
  wait: workerWaitSchema.optional(),
  /** The parent's deadline-less completion wait on this worker (hearsay-tools/cezarion#1301). */
  completionWait: workerCompletionWaitSchema.optional(),
  destroy: workerDestroyViewSchema.optional(),
  outcome: workerOutcomeSchema.optional(),
  /** How this host contains the worker's processes (ADR 0032). `contained`: destroy ends every
   *  descendant. `scoped`: it ends the worker's own process groups; a detached descendant can survive. */
  scope: z.object({ backend: z.enum(['cgroup', 'job', 'groups']), guarantee: z.enum(['contained', 'scoped']) }).strict().optional(),
});
export type WorkerInspection = z.infer<typeof workerInspectionSchema>;

/** Small summaries omit inspection inputs, wait payloads and assistant output. */
export const workerListEntrySchema = workerInspectionSchema.pick({
  workerId: true, parentRunId: true, supervisorRunId: true, status: true, workspace: true, hold: true, destroy: true,
}).extend({
  revision: z.number().int().nonnegative(),
  settled: z.boolean(),
  destroyed: z.boolean(),
}).strict();
export const workerListResultSchema = z.object({ workers: z.array(workerListEntrySchema).max(1_024) }).strict();
export type WorkerListResult = z.infer<typeof workerListResultSchema>;
/** Receipt offsets are scoped to the authenticated parent; each page examines at most 32. */
export const workerListQuerySchema = z.object({ offset: z.string().regex(/^\d{1,4}$/).refine(value => Number(value) <= 1_024).optional() }).strict();
export type WorkerListQuery = z.infer<typeof workerListQuerySchema>;
export const workerListPageSchema = workerListResultSchema.extend({
  workers: z.array(workerListEntrySchema).max(32),
  nextOffset: z.number().int().min(1).max(1_024).optional(),
}).strict();
export type WorkerListPage = z.infer<typeof workerListPageSchema>;

export const workerDiffSchema = z.object({
  workerId: z.uuid(),
  baselineSha: commitShaSchema,
  diff: z.string().max(400_000),
  truncated: z.boolean(),
});
export type WorkerDiff = z.infer<typeof workerDiffSchema>;

/** The largest line window one `worker summary` call returns. */
export const WORKER_SUMMARY_LIMIT_MAX = 5_000;
/** The most characters one `worker summary` page carries; the page ends at a line boundary before it. */
export const WORKER_SUMMARY_PAGE_CHARS = 100_000;
/** A line window of a worker's full final message: `offset` is the first line, counted from 1. A line
 *  longer than a page counts as several lines of at most `WORKER_SUMMARY_PAGE_CHARS` characters. */
export const workerSummaryRequestSchema = z.object({
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(WORKER_SUMMARY_LIMIT_MAX).optional(),
}).strict();
export type WorkerSummaryRequest = z.infer<typeof workerSummaryRequestSchema>;
export const workerSummaryPageSchema = z.object({
  workerId: z.uuid(), revision: z.number().int().nonnegative(),
  source: z.enum(['assistant', 'failure']), seq: z.number().int().nonnegative(),
  totalLines: z.number().int().positive(),
  /** The first line `text` holds, counted from 1, and how many lines it holds. */
  offset: z.number().int().min(1), lineCount: z.number().int().nonnegative(),
  text: z.string().max(WORKER_SUMMARY_PAGE_CHARS),
  /** The offset of the next page; absent on the last page. */
  nextOffset: z.number().int().min(2).optional(),
}).strict();
export type WorkerSummaryPage = z.infer<typeof workerSummaryPageSchema>;

export const workerStopResultSchema = z.object({
  workerId: z.uuid(),
  state: z.enum(['stopping', 'terminated']),
});
export type WorkerStopResult = z.infer<typeof workerStopResultSchema>;

/** At most this many unreached commits a destroy refusal names (hearsay-tools/squawk#4659). */
export const WORKER_DESTROY_UNREACHED_MAX = 10;

/** Work a destroy would delete (hearsay-tools/squawk#3553): files with uncommitted changes in the
 * worker directory (untracked included, ignored excluded), and commits on the worker branch, or
 * only in its reflog, that no other branch or remote-tracking ref reaches and whose changes no
 * candidate ref already holds. `unreached` names the first of those commits, newest first, and
 * marks the ones only the reflog keeps (hearsay-tools/squawk#4659). */
export const workerDestroyWorkSchema = z.object({
  uncommittedFiles: z.number().int().nonnegative(),
  commits: z.number().int().nonnegative(),
  unreached: z.array(z.object({ sha: commitShaSchema, reflogOnly: z.boolean() }).strict()).max(WORKER_DESTROY_UNREACHED_MAX).optional(),
}).strict();
export type WorkerDestroyWork = z.infer<typeof workerDestroyWorkSchema>;

/** An explicit destroy's body. Without `discardWork`, a destroy that would delete work refuses
 * and names it; with it, the work is deleted (hearsay-tools/squawk#3553). */
export const workerDestroyRequestSchema = z.object({ discardWork: z.literal(true).optional() }).strict();
export type WorkerDestroyRequest = z.infer<typeof workerDestroyRequestSchema>;

export const workerDestroyResultSchema = z.object({
  workerId: z.uuid(),
  state: z.enum(['complete', 'incomplete']),
  /** Set when the destroy refused because it would delete this work. */
  work: workerDestroyWorkSchema.optional(),
  deleted: z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('worktree'), path: z.string().max(8192) }).strict(),
    z.object({ kind: z.literal('branch'), ref: z.string().max(1024) }).strict(),
  ])).max(2).optional(),
  remaining: remainingSchema,
  error: errorSchema.optional(),
});
export type WorkerDestroyResult = z.infer<typeof workerDestroyResultSchema>;

/** #816: outstanding allocations against `limit`, lifetime creations against `creationLimit`. */
export const workerCapacitySchema = z.object({
  outstanding: z.number().int().nonnegative(),
  limit: z.number().int().nonnegative(),
  created: z.number().int().nonnegative(),
  creationLimit: z.number().int().nonnegative(),
}).strict();
export type WorkerCapacity = z.infer<typeof workerCapacitySchema>;

/** A related run's display title: the three fields `runTitle` reads (#864). The cockpit's run list
 *  carries only the newest archived runs, so the relationships answer names its own runs. */
export const relatedRunTitleSchema = z.object({
  squawkCode: z.string().optional(),
  id: z.string(),
  title: z.string(),
  titleSummary: z.string().optional(),
  titleOrigin: z.enum(['user', 'auto', 'marker']).optional(),
});
export type RelatedRunTitle = z.infer<typeof relatedRunTitleSchema>;

export const runRelationshipsSchema = z.object({
  parentRunId: z.uuid().optional(),
  /** For a worker that another worker supervises: that worker. Absent: `parentRunId` supervises it. */
  supervisorRunId: z.uuid().optional(),
  /** A root's whole family; a worker's supervised workers. */
  workers: z.array(workerInspectionSchema).max(1_024),
  /** The parent's and the supervisor's title for a worker, each listed worker's; absent when there is none. */
  titles: z.array(relatedRunTitleSchema).max(1_025).optional(),
  /** Present for a delegation root only. */
  capacity: workerCapacitySchema.optional(),
});
export type RunRelationships = z.infer<typeof runRelationshipsSchema>;

export const delegationErrorResponseSchema = z.object({
  code: z.enum([
    'unavailable_transport', 'unauthenticated', 'denied_scope', 'invalid_input',
    'invalid_baseline', 'incompatible_state', 'capacity_limit', 'unavailable_diff', 'incomplete_cleanup',
    'stale_question',
  ]),
  error: errorSchema,
  modelChoices: modelChoicesSchema.optional(),
});
export type DelegationErrorResponse = z.infer<typeof delegationErrorResponseSchema>;

export const workerParamsSchema = z.object({ workerId: runAddressSchema }).strict();
export type WorkerParams = z.infer<typeof workerParamsSchema>;
export const workerSpawnResultSchema = z.object({ workerId: z.uuid(), squawkCode: z.string().optional(), baselineSha: commitShaSchema }).strict();
export type WorkerSpawnResult = z.infer<typeof workerSpawnResultSchema>;
export const workerSteerResultSchema = z.object({ workerId: z.uuid(), state: z.enum(['queued', 'delivered']) }).strict();
export type WorkerSteerResult = z.infer<typeof workerSteerResultSchema>;
export const workerAnswerRequestSchema = z.object({
  askSeq: z.number().int().nonnegative(),
  text: z.string().max(100_000).refine(text => text.trim().length > 0, { message: 'answer text is required' }),
  id: z.uuid().optional(),
}).strict();
export type WorkerAnswerRequest = z.infer<typeof workerAnswerRequestSchema>;
export const workerAnswerResultSchema = z.object({
  workerId: z.uuid(),
  askSeq: z.number().int().nonnegative(),
  state: z.enum(['queued', 'delivered']),
}).strict();
export type WorkerAnswerResult = z.infer<typeof workerAnswerResultSchema>;
export const workerWaitResultSchema = z.object({ wait: workerWaitSchema, instruction: z.string().min(1).max(1_000) }).strict();
export type WorkerWaitResult = z.infer<typeof workerWaitResultSchema>;
export const workerEmptyRequestSchema = z.object({}).strict();

export const workerCancelWaitRequestSchema = z.object({ waitId: z.uuid() }).strict();
export type WorkerCancelWaitRequest = z.infer<typeof workerCancelWaitRequestSchema>;
export const workerCancelWaitResultSchema = z.object({ wait: workerWaitSchema }).strict();
export type WorkerCancelWaitResult = z.infer<typeof workerCancelWaitResultSchema>;

/**
 * `cez message wait --peer` (hearsay-tools/cezarion#1995): a root task waits on 1–32 named peer
 * root tasks, with a deadline of 1–7,200 s (default 600). The wait answers as its list entry does:
 * its phase, and once it resolved, why and from which peer.
 */
export const peerWaitRequestSchema = z.object({
  peerIds: runAddressesSchema,
  timeoutSeconds: z.number().int().min(1).max(7200).default(600),
}).strict();
export type PeerWaitRequest = z.infer<typeof peerWaitRequestSchema>;
/**
 * Why a peer wait resolved: a message of any kind from a named peer, with both ids; a named peer that
 * settled (`review`, `done`, `failed`, `cancelled`) or was deleted, with its id; or the deadline.
 */
export const peerWaitResultSchema = z.discriminatedUnion('reason', [
  z.object({ reason: z.literal('message'), peerRunId: z.uuid(), messageId: z.uuid() }).strict(),
  z.object({ reason: z.literal('settled'), peerRunId: z.uuid() }).strict(),
  z.object({ reason: z.literal('timeout') }).strict(),
]);
export type PeerWaitResult = z.infer<typeof peerWaitResultSchema>;
/** A resolved or delivered peer wait carries its result, an open one none; a cancelled one keeps
 *  the result it had, if it had one. The entry and its CLI view share the rule. */
export function refinePeerWaitResult(wait: { phase: string; result?: PeerWaitResult | undefined }, ctx: z.RefinementCtx): void {
  if ((wait.phase === 'resolved' || wait.phase === 'delivered') && !wait.result) ctx.addIssue({ code: 'custom', message: `a ${wait.phase} peer wait has a result`, path: ['result'] });
  if (wait.phase === 'open' && wait.result) ctx.addIssue({ code: 'custom', message: 'an open peer wait has no result', path: ['result'] });
}
export const peerWaitViewSchema = z.object({
  id: z.uuid(),
  peerIds: workerIdsSchema,
  deadline: z.iso.datetime(),
  phase: z.enum(['open', 'resolved', 'delivered', 'cancelled']),
  result: peerWaitResultSchema.optional(),
}).strict().superRefine(refinePeerWaitResult);
export type PeerWaitView = z.infer<typeof peerWaitViewSchema>;
export const peerWaitRegisteredSchema = z.object({ wait: peerWaitViewSchema, instruction: z.string().min(1).max(1_000) }).strict();
export const peerCancelWaitResultSchema = z.object({ wait: peerWaitViewSchema }).strict();
/** What `POST /delegation/wait` and `/cancel-wait` answer: a worker or request wait, or a peer wait. */
export const delegationWaitResultSchema = z.union([workerWaitResultSchema, peerWaitRegisteredSchema]);
export const delegationCancelWaitResultSchema = z.union([workerCancelWaitResultSchema, peerCancelWaitResultSchema]);
