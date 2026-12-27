import type { Home } from '../home/home.ts';
import { createHash } from 'node:crypto';
import { workerInputRecipeSchema, type WorkerInputRecipe } from '@open-mercato/cezar-contract/delegation';
import { isAbsolute } from 'node:path';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { latestSessionStep, removedRunnerStepAfter } from '@open-mercato/cezar-contract/run-predicates';
import { accountLayout, profileEnv, supportsProfiles } from './agent-profiles.ts';
import { registeredRunnerIdSchema } from './runner-id-schema.ts';
import type { ResolvedAgentProfile } from '../workspace/agent-profiles.ts';
import { agentHomeDir, claudeStateFilePath } from '../paths.ts';
import { workflowDefSchema, QUICK_TASK_WORKFLOW, stepKind, type WorkflowDef, type WorkflowStepDef } from '../workflows/types.ts';
import type { RunLookup, TaskExecutions } from '../runs/ports.ts';
import type { RunRecord, RunStore } from '../runs/store.ts';
import { AGENT_MODELS_LOCKED_ERROR, agentModelsLocked } from './agent-model-policy.ts';
import { buildChildEnv } from './agent-env.ts';
import { writePrivateRecord } from '../runs/private-record-file.ts';

const absolutePathSchema = z.string().min(1).max(4096).refine(isAbsolute).refine(path => !/[\u0000-\u001f\u007f]/.test(path));

/** Internal durable evidence, never a public environment override or credential snapshot. */
export const workerAccountBindingSchema = z.object({
  provider: registeredRunnerIdSchema(),
  profileId: z.string().min(1).max(64),
  homePath: absolutePathSchema.optional(),
  // Only an explicitly verified selection can grant discovery. Legacy records never infer it.
  providerDiscoveryHome: absolutePathSchema.optional(),
  // Identical config directories can have different state/login files depending on invocation.
  claudeLayout: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('native'), statePath: absolutePathSchema }).strict(),
    z.object({ kind: z.literal('relocated') }).strict(),
  ]).optional(),
}).strict().refine(binding => binding.homePath !== undefined
  ? supportsProfiles(binding.provider)
  // A default that binds no home spawns bare.
  : binding.profileId === 'default' && !accountLayout(binding.provider).defaultBindsHome)
  .refine(binding => accountLayout(binding.provider).stateFile === 'beside-home'
    ? binding.claudeLayout !== undefined && (binding.claudeLayout.kind !== 'native' || binding.profileId === 'default')
    : binding.claudeLayout === undefined);
export type WorkerAccountBinding = z.infer<typeof workerAccountBindingSchema>;

// Required private evidence; absent properties and explicit empty grants differ.
const workerGrantsSchema = z.object({
  allowedTools: z.array(z.string()).optional(),
  bashAllowlist: z.array(z.string()).optional(),
}).strict();
/** What one agent step of an owned worker may run under: pinned at acceptance, read at every launch. */
const workerStepIdentityFieldsSchema = z.object({
  account: workerAccountBindingSchema,
  grants: workerGrantsSchema,
  model: z.string().min(1).max(512).optional(),
  effort: z.string().min(1).max(128).optional(),
});
export type WorkerStepIdentity = z.infer<typeof workerStepIdentityFieldsSchema>;

const acceptedWorkerIdentityCoreSchema = workerStepIdentityFieldsSchema.extend({
  kind: z.literal('accepted'),
  /** Binds new input recipes; absence retains compatibility with pre-context identities. */
  contextHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  /** Binds the public `workflowDef` a catalog worker runs (#451); absent means the built-in quick-task. */
  workflowHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  /**
   * One entry per agent step of the accepted chain (#452), so a codex step and a claude step
   * each run under their own account, model, effort and grants. The run-level fields above
   * hold the FIRST agent step's values: evidence written before this list existed has only
   * those, and `workerStepIdentity` answers every step from them.
   */
  steps: z.array(workerStepIdentityFieldsSchema.extend({ stepId: z.string().min(1) }).strict()).min(1).optional(),
}).strict();

const workerPendingOverrideSchema = z.object({
  stepId: z.string().min(1).optional(),
  /** `string` sets the model; `null` clears it; omitted keeps the base value. */
  model: z.string().min(1).max(512).nullable().optional(),
  /** `string` sets the effort; `null` clears it; omitted keeps the base value. */
  effort: z.string().min(1).max(128).nullable().optional(),
  workflowHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict();
export type WorkerPendingOverride = z.infer<typeof workerPendingOverrideSchema>;

export const acceptedWorkerIdentitySchema = acceptedWorkerIdentityCoreSchema.extend({
  /** Compact crash-recovery staging for an in-flight same-runner model/effort override before runs.db commits. */
  pending: workerPendingOverrideSchema.optional(),
}).strict();
export type AcceptedWorkerIdentity = z.infer<typeof acceptedWorkerIdentitySchema>;
const WORKER_IDENTITY_MAX_BYTES = 65536;

/** The identity one agent step runs under. Explicit entries are authority; a legacy identity answers with its run-level view. */
export function workerStepIdentity(identity: AcceptedWorkerIdentity, stepId: string): WorkerStepIdentity {
  if (identity.steps === undefined) {
    return { account: identity.account, grants: identity.grants,
      ...(identity.model === undefined ? {} : { model: identity.model }), ...(identity.effort === undefined ? {} : { effort: identity.effort }) };
  }
  const entry = identity.steps.find(step => step.stepId === stepId);
  if (!entry) throw new WorkerIdentityError(`Accepted worker step identity is unavailable for "${stepId}"`);
  const { stepId: _stepId, ...fields } = entry;
  return fields;
}
export const workerExecutionIdentitySchema = z.union([
  acceptedWorkerIdentitySchema,
  // Only explicitly written by the internal owned-creation primitive. Absence never means legacy.
  z.object({ kind: z.literal('internal'), workflowHash: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict(),
]);
export type WorkerExecutionIdentity = z.infer<typeof workerExecutionIdentitySchema>;
export class WorkerIdentityError extends Error {}

/** Private process-generation evidence; never part of run JSON or SSE. */
export function readWorkerIdentity(executions: Pick<TaskExecutions, 'identityPath'>, id: string): WorkerExecutionIdentity | undefined {
  try {
    const fd = openSync(executions.identityPath(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > WORKER_IDENTITY_MAX_BYTES || (info.mode & 0o077)) return undefined;
      const buffer = Buffer.alloc(WORKER_IDENTITY_MAX_BYTES + 1); const count = readSync(fd, buffer, 0, buffer.length, 0);
      return workerExecutionIdentitySchema.parse(JSON.parse(buffer.subarray(0, count).toString('utf8')));
    } finally { closeSync(fd); }
  } catch { return undefined; }
}

export function writeWorkerIdentity(executions: Pick<TaskExecutions, 'identityPath'>, id: string, identity: WorkerExecutionIdentity): void {
  const content = JSON.stringify(identity);
  if (Buffer.byteLength(content) > WORKER_IDENTITY_MAX_BYTES) throw new WorkerIdentityError('Worker execution identity exceeds maximum size');
  // Immutable acceptance evidence. An orphan from failed index publication cannot be adopted.
  const fd = openSync(executions.identityPath(id, true), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
}

/** Atomically replace an existing worker identity after a same-runner model/effort override. */
export function updateWorkerIdentity(executions: Pick<TaskExecutions, 'identityPath'>, id: string, identity: WorkerExecutionIdentity): void {
  const parsed = workerExecutionIdentitySchema.parse(identity);
  if (Buffer.byteLength(JSON.stringify(parsed), 'utf8') > WORKER_IDENTITY_MAX_BYTES) {
    throw new WorkerIdentityError('Worker execution identity exceeds maximum size');
  }
  writePrivateRecord(executions.identityPath(id, true), parsed);
}

export interface WorkerModelEffortPatch {
  /** `undefined` keeps the pin; `''` clears it; non-empty sets it. */
  model?: string | undefined;
  /** `undefined` keeps the pin; `''` clears it; canonical effort sets it. */
  effort?: string | undefined;
}

function applyStepModelEffort<T extends { model?: string | undefined; effort?: string | undefined }>(entry: T, patch: WorkerModelEffortPatch): T {
  const { model: prevModel, effort: prevEffort, ...rest } = entry;
  const nextModel = patch.model === undefined ? prevModel : patch.model === '' ? undefined : patch.model;
  const nextEffort = patch.effort === undefined ? prevEffort : patch.effort === '' ? undefined : patch.effort;
  return {
    ...rest,
    ...(nextModel === undefined ? {} : { model: nextModel }),
    ...(nextEffort === undefined ? {} : { effort: nextEffort }),
  } as unknown as T;
}

function patchBoundWorkflow(workflow: WorkflowDef | undefined, targetStepId: string | undefined, patch: WorkerModelEffortPatch): WorkflowDef | undefined {
  if (!workflow || targetStepId === undefined) return undefined;
  let changed = false;
  const steps = workflow.steps.map(step => {
    if (step.id !== targetStepId) return step;
    const next = applyStepModelEffort(step, patch);
    if (next.model !== step.model || next.effort !== step.effort) changed = true;
    return next;
  });
  return changed ? { ...workflow, steps } : undefined;
}

/**
 * Update a worker's same-runner model and/or effort on the targeted step while keeping its pinned
 * account, tool grants, and context hash fixed. Returns the replacement private identity and the
 * matching public run patch, or `undefined` when nothing changes.
 */
export function patchWorkerIdentity(
  run: RunRecord,
  rawIdentity: AcceptedWorkerIdentity,
  stepId: string | undefined,
  patch: WorkerModelEffortPatch,
): { identity: AcceptedWorkerIdentity; pending: WorkerPendingOverride; runPatch: { model?: string | undefined; effort?: string | undefined; modelIdentity?: undefined; workflowDef?: WorkflowDef } } | undefined {
  if (patch.model === undefined && patch.effort === undefined) return undefined;
  const identity = resolveWorkerIdentity(run, rawIdentity);
  const runPatch: { model?: string | undefined; effort?: string | undefined; modelIdentity?: undefined; workflowDef?: WorkflowDef } = {};
  let nextIdentity: AcceptedWorkerIdentity;
  let targetStepId = stepId;
  if (identity.steps === undefined) {
    nextIdentity = applyStepModelEffort(identity, patch);
    runPatch.model = nextIdentity.model;
    runPatch.effort = nextIdentity.effort;
    runPatch.modelIdentity = undefined;
  } else {
    const index = stepId === undefined ? 0 : identity.steps.findIndex(step => step.stepId === stepId);
    if (index < 0) throw new WorkerIdentityError(`Accepted worker step identity is unavailable for "${stepId}"`);
    const updatedStep = applyStepModelEffort(identity.steps[index]!, patch);
    targetStepId = updatedStep.stepId;
    const steps = identity.steps.map((step, i) => i === index ? updatedStep : step);
    const updatedRunLevel = index === 0 ? applyStepModelEffort(identity, patch) : identity;
    nextIdentity = { ...updatedRunLevel, steps };
    if (index === 0) {
      runPatch.model = nextIdentity.model;
      runPatch.effort = nextIdentity.effort;
    }
    runPatch.modelIdentity = undefined;
  }
  const nextWorkflow = patchBoundWorkflow(run.workflowDef, targetStepId, patch);
  let nextWorkflowHash: string | undefined;
  if (nextWorkflow) {
    runPatch.workflowDef = nextWorkflow;
    if (nextIdentity.workflowHash !== undefined) {
      nextWorkflowHash = workerWorkflowHash(nextWorkflow);
      nextIdentity = { ...nextIdentity, workflowHash: nextWorkflowHash };
    }
  }
  const validated = acceptedWorkerIdentitySchema.parse(nextIdentity);
  if (JSON.stringify(validated) === JSON.stringify(identity) && runPatch.workflowDef === undefined) return undefined;
  const pending = workerPendingOverrideSchema.parse({
    ...(identity.steps === undefined || targetStepId === undefined ? {} : { stepId: targetStepId }),
    ...(patch.model === undefined ? {} : { model: patch.model === '' ? null : patch.model }),
    ...(patch.effort === undefined ? {} : { effort: patch.effort === '' ? null : patch.effort }),
    ...(nextWorkflowHash === undefined ? {} : { workflowHash: nextWorkflowHash }),
  });
  return { identity: validated, pending, runPatch };
}

export function captureWorkerAccount(profile: ResolvedAgentProfile, env: NodeJS.ProcessEnv = process.env, trustedHome?: string): WorkerAccountBinding | undefined {
  const layout = accountLayout(profile.provider);
  const provenance = trustedHome === profile.path && absolutePathSchema.safeParse(trustedHome).success
    ? { providerDiscoveryHome: trustedHome } : {};
  if (!supportsProfiles(profile.provider) || (profile.isDefault && !layout.defaultBindsHome)) {
    return { provider: profile.provider, profileId: 'default', ...provenance };
  }
  // A home whose state file sits beside it binds the home the child env resolves, and records that
  // layout. Bind an existing symlink to its actual home. A native first-run home may not exist yet.
  const childHome = agentHomeDir(profile.provider, env);
  let homePath = layout.stateFile === 'beside-home' ? childHome : profile.path;
  try {
    homePath = realpathSync(homePath);
  } catch { /* The owned consumer still requires it to exist. */ }
  const claudeLayout = layout.stateFile !== 'beside-home' ? undefined
    : env.CLAUDE_CONFIG_DIR?.trim() ? { kind: 'relocated' as const }
    : { kind: 'native' as const, statePath: claudeStateFilePath(childHome, env) };
  const parsed = workerAccountBindingSchema.safeParse({ provider: profile.provider, profileId: profile.id, homePath, ...provenance,
    ...(claudeLayout === undefined ? {} : { claudeLayout }) });
  return parsed.success ? parsed.data : undefined;
}

export function boundWorkerAccountEnv(binding: WorkerAccountBinding, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (binding.homePath === undefined) return {};
  try {
    if (!statSync(binding.homePath).isDirectory() || realpathSync(binding.homePath) !== binding.homePath) throw new Error();
  } catch { throw new WorkerIdentityError('Accepted worker account identity is unavailable'); }
  if (binding.claudeLayout?.kind === 'native') {
    const nativeHome = agentHomeDir('claude', env);
    try {
      if (env.CLAUDE_CONFIG_DIR?.trim() || claudeStateFilePath(nativeHome, env) !== binding.claudeLayout.statePath ||
          realpathSync(nativeHome) !== binding.homePath) throw new Error();
    } catch { throw new WorkerIdentityError('Accepted native Claude account layout is unavailable'); }
    return {};
  }
  return profileEnv(binding.provider, binding.homePath);
}

/** Canonical schema order makes equivalent persisted object ordering immaterial. */
export function workerContextHash(context: WorkerInputRecipe): string {
  return createHash('sha256').update(JSON.stringify(workerInputRecipeSchema.parse(context))).digest('hex');
}

/** Canonical schema order, as for the context recipe: key order in the persisted record is immaterial. */
export function workerWorkflowHash(workflow: WorkflowDef): string {
  return createHash('sha256').update(JSON.stringify(workflowDefSchema.parse(workflow))).digest('hex');
}

/**
 * Resolve this step’s account environment from agent-accounts.json and record its id. Ordinary
 * steps prefer the recorded account, then a matching run override, then project selection and
 * default. Keep account and session ids paired; owned workers use pinned identity.
 */
/**
 * Ordinary runs retain mutable discovery; owned runs require explicit durable evidence. With a
 * `stepId`, the step's own pinned entry is checked too (#452): its account must still be
 * available and its model/effort must clear the lock, exactly as the run-level fields must.
 */
function stripPendingIdentity(identity: AcceptedWorkerIdentity): AcceptedWorkerIdentity {
  if (identity.pending === undefined) return identity;
  const { pending: _pending, ...base } = identity;
  return base;
}

function matchesRunIdentity(run: RunRecord, identity: AcceptedWorkerIdentity): boolean {
  if (run.runner !== identity.account.provider || run.agentProfile !== identity.account.profileId ||
      run.model !== identity.model || run.effort !== identity.effort) {
    return false;
  }
  if (identity.workflowHash !== undefined) {
    if (!run.workflowDef || workerWorkflowHash(run.workflowDef) !== identity.workflowHash) return false;
  }
  return true;
}

function applyPendingOverride(base: AcceptedWorkerIdentity, pending: WorkerPendingOverride): AcceptedWorkerIdentity {
  const patch: WorkerModelEffortPatch = {
    ...(pending.model === undefined ? {} : { model: pending.model ?? '' }),
    ...(pending.effort === undefined ? {} : { effort: pending.effort ?? '' }),
  };
  let next: AcceptedWorkerIdentity;
  if (base.steps === undefined) {
    next = applyStepModelEffort(base, patch);
  } else {
    const index = pending.stepId === undefined ? 0 : base.steps.findIndex(step => step.stepId === pending.stepId);
    if (index < 0) return base;
    const updatedStep = applyStepModelEffort(base.steps[index]!, patch);
    const steps = base.steps.map((step, i) => i === index ? updatedStep : step);
    const runLevel = index === 0 ? applyStepModelEffort(base, patch) : base;
    next = { ...runLevel, steps };
  }
  return pending.workflowHash === undefined ? next : { ...next, workflowHash: pending.workflowHash };
}

/**
 * Reconcile a crash-recovery `pending` same-runner override against the persisted `RunRecord`.
 * If `runs.db` committed the override (`pending` matches `run`), `pending` is active; otherwise
 * the pre-override base identity stays active so a crash on either side of the DB commit recovers.
 */
export function resolveWorkerIdentity(run: RunRecord, identity: AcceptedWorkerIdentity): AcceptedWorkerIdentity {
  const base = stripPendingIdentity(identity);
  if (identity.pending === undefined) return base;
  if (matchesRunIdentity(run, base)) return base;
  const candidate = applyPendingOverride(base, identity.pending);
  if (matchesRunIdentity(run, candidate)) return candidate;
  return base;
}

export function workerIdentity(store: RunLookup & { readonly taskExecutions: Pick<TaskExecutions, 'identityPath'> }, repoRoot: string, runId: string, stepId: string | undefined, home: Home) {
  const run = store.getRun(runId);
  if (run?.delegation?.role !== 'worker') return undefined;
  const raw = readWorkerIdentity(store.taskExecutions, runId);
  if (!raw) throw new WorkerIdentityError('Worker execution identity evidence is unavailable');
  if (raw.kind === 'internal') return undefined;
  const identity = resolveWorkerIdentity(run, raw);
  validateWorkerIdentity(repoRoot, run, identity, run.delegation.context, home);
  // Availability is checked for the account about to be USED: the selected step's entry when
  // there is one, and the single run-level account only for a legacy identity that has no
  // per-step list. A per-step identity checked without a step (the evidence-only calls in
  // `execute`, `runContinuation` and `ownedJob`) binds nothing here — the launch resolves its
  // step and binds that account — so a first-step login removed after its step finished never
  // stops a later step, a Continue or a recovery whose own account is intact (#465).
  const step = stepId === undefined ? undefined : workerStepIdentity(identity, stepId);
  if (step && agentModelsLocked(repoRoot, process.env, home) && (step.model !== undefined || step.effort !== undefined)) {
    throw new WorkerIdentityError(`Accepted worker settings cannot run: ${AGENT_MODELS_LOCKED_ERROR}`);
  }
  const account = step?.account ?? (identity.steps === undefined ? identity.account : undefined);
  if (account) boundWorkerAccountEnv(account, buildChildEnv({ backend: account.provider }));
  return identity;
}

function validateWorkerIdentity(repoRoot: string, run: RunRecord, identity: AcceptedWorkerIdentity, context: WorkerInputRecipe | undefined, home: Home): void {
  if (identity.contextHash !== undefined && (!context || workerContextHash(context) !== identity.contextHash)) {
    throw new WorkerIdentityError('Accepted worker context recipe is unavailable or changed');
  }
  ownedWorkflow(run, identity);
  if (agentModelsLocked(repoRoot, process.env, home) && (identity.model !== undefined || identity.effort !== undefined)) {
    throw new WorkerIdentityError(`Accepted worker settings cannot run: ${AGENT_MODELS_LOCKED_ERROR}`);
  }
  if (run.runner !== identity.account.provider || run.agentProfile !== identity.account.profileId ||
      run.model !== identity.model || run.effort !== identity.effort) {
    throw new WorkerIdentityError('Accepted worker execution identity does not match its run');
  }
}

/**
 * The steps a continuation may extend. An accepted worker's public `workflowDef` is authority
 * only while its identity binds it: a catalog chain through `ownedWorkflow`, and the default
 * quick-task from the built-in constant, exactly the definition `ownedJob` launches — a salvaged
 * or edited public record never picks which pinned identity a turn runs under.
 */
export function continuationDefSteps(store: RunStore, record: RunRecord | undefined): WorkflowStepDef[] | undefined {
  if (record?.delegation?.role === 'worker') {
    const identity = readWorkerIdentity(store.taskExecutions, record.id);
    if (identity?.kind === 'accepted') return (ownedWorkflow(record, identity) ?? QUICK_TASK_WORKFLOW).steps;
  }
  return record?.workflowDef?.steps;
}

/**
 * The definition step a continuation extends: the one owning the continued session, else the
 * chain's last agent step. A run with no recorded session, and a synthetic `continue-N` owner
 * saved without the step it continues, extend the run's tail. Callers pass the continued
 * session, never only the resumable one, so a Continue that opens a fresh session keeps its step
 * (hearsay-tools/cezarion#2991). Shared by `continueRun` (which identity to hold the override
 * against) and `runContinuation` (which tools, model, effort and account the turn gets).
 */
export function continuationDefStep(store: RunStore, record: RunRecord | undefined, sessionId: string | undefined, untouched = false): WorkflowStepDef | undefined {
  const defSteps = continuationDefSteps(store, record);
  if (defSteps === undefined) return undefined;
  if (untouched) return defSteps.find((s) => stepKind(s) === 'agent');
  if (sessionId !== undefined && !record?.steps.some((s) => s.sessionId === sessionId)) return undefined;
  return continuedDefStep(defSteps, record, sessionId) ?? [...defSteps].reverse().find((s) => stepKind(s) === 'agent');
}

export { removedRunnerStepAfter } from '@open-mercato/cezar-contract/run-predicates';

/**
 * The definition step a Continue continues when the run names one: the failed step of a `resume`
 * cursor, else the step owning the continued session. When the step that holds that session last
 * is a synthetic `continue-N`, it names the step it recorded at admission (`continuesStepId`,
 * ADR 0064, hearsay-tools/squawk#3024); otherwise the first step that holds the session owns it.
 * Undefined when only the tail fallback of `continuationDefStep` would answer.
 */
export function continuedDefStep(defSteps: readonly WorkflowStepDef[], record: RunRecord | undefined, sessionId: string | undefined): WorkflowStepDef | undefined {
  const resumed = record?.workflowCursor?.mode === 'resume' ? record.workflowCursor.stepId : undefined;
  const ciSource = resumed === undefined ? undefined : defSteps.find(step => step.id === resumed && stepKind(step) === 'agent');
  if (ciSource && record?.steps.find(step => step.id === ciSource.id)?.status === 'failed') return ciSource;
  // The latest work ran on a runner Squawk no longer ships: its session is gone, and it is still
  // the step the task continues (hearsay-tools/squawk#3715).
  const removed = record ? removedRunnerStepAfter(record.steps, sessionId) : undefined;
  if (removed) return defSteps.find((s) => s.id === (removed.synthetic === 'continuation' && removed.continuesStepId !== undefined ? removed.continuesStepId : removed.id));
  const holders = sessionId === undefined ? [] : record?.steps.filter((s) => s.sessionId === sessionId) ?? [];
  const latest = latestSessionStep(holders);
  const extended = latest?.synthetic === 'continuation' && latest.continuesStepId !== undefined ? latest.continuesStepId : holders[0]?.id;
  return defSteps.find((s) => s.id === extended);
}

/**
 * The catalog chain an owned worker runs (#451), or undefined for the built-in quick-task.
 * The public `workflowDef` is mutable state, so it is authority only while the private
 * identity's hash binds it — the same shape as the context recipe. A tampered or lost
 * definition refuses execution instead of quietly running quick-task or the edit.
 */
export function ownedWorkflow(run: RunRecord, identity: WorkerExecutionIdentity | undefined): WorkflowDef | undefined {
  const resolved = identity?.kind === 'accepted' ? resolveWorkerIdentity(run, identity) : identity;
  if (resolved?.workflowHash === undefined) return undefined;
  if (!run.workflowDef || workerWorkflowHash(run.workflowDef) !== resolved.workflowHash) {
    throw new WorkerIdentityError('Accepted worker workflow definition is unavailable or changed');
  }
  return run.workflowDef;
}
