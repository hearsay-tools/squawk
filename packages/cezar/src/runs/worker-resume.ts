import type { ModelChoices } from '@open-mercato/cezar-contract';
import { latestSessionStep } from '@open-mercato/cezar-contract/run-predicates';
import { isUsageLimitHold } from '@open-mercato/cezar-contract/usage-limit-hold';
import { buildChildEnv } from '../core/agent-env.ts';
import { DelegationPolicyError } from '../core/delegation-error.ts';
import { boundWorkerAccountEnv, continuationDefStep, workerIdentity, workerStepIdentity } from '../core/execution-identity.ts';
import { formatModelIdentity, normalizeModelForBackend } from '../core/model-identity.ts';
import { modelConflictsWithRunner } from '../core/model-presets.ts';
import type { Home } from '../home/home.ts';
import { isUntouchedCancelledRun } from '../workflows/run/run-guards.ts';
import { verifySharedWorkspace } from '../workspaces/shared-workspace-core.ts';
import { verifyResumableOwnedWorkspace } from '../workspaces/workspace.ts';
import { freshWorkerSession } from './delegation-state.ts';
import type { RunRecord, RunStore } from './store.ts';

export interface WorkerResumePreflightOptions {
  store: RunStore;
  root: string;
  home: Home;
  requestedModel?: string | undefined;
  /** Synchronous authorization and admission gate. Runs before any async I/O and again after every await.
   *  Return `undefined` only when an exact idempotent retry needs no preflight. */
  checkAuth: () => RunRecord | undefined;
  readConfiguredProvider: (runner: string, root: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>;
  checkCatalogModel?: ((
    runner: string,
    requested: string,
    backendModel: string | undefined,
    modelIdentity: string | undefined,
  ) => Promise<ModelChoices | undefined>) | undefined;
}

export interface WorkerResumePreflightResult {
  target?: RunRecord | undefined;
  model?: string | undefined;
}

function needsWorkspaceVerification(recipient: RunRecord): boolean {
  if (recipient.delegation?.role !== 'worker' || recipient.delegation.destroy) return false;
  if (!freshWorkerSession(recipient) && recipient.status !== 'cancelled') return false;
  return !['queued', 'running', 'waiting'].includes(recipient.status) || isUsageLimitHold(recipient);
}

async function assertResumableWorkerWorkspace(root: string, recipient: RunRecord): Promise<void> {
  if (!needsWorkspaceVerification(recipient) || recipient.delegation?.role !== 'worker') return;
  try {
    if (recipient.delegation.workspace.kind === 'owned-isolated') {
      await verifyResumableOwnedWorkspace(root, recipient);
    } else if (recipient.delegation.workspace.kind === 'shared') {
      await verifySharedWorkspace(root, recipient);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new DelegationPolicyError(
      'incompatible_state',
      `Worker worktree or branch is gone (${detail}); --resume cannot restart it. Spawn a new worker with the follow-up instruction`,
    );
  }
}

function resolveWorkerResumeTarget(store: RunStore, root: string, home: Home, recipient: RunRecord) {
  const untouched = isUntouchedCancelledRun(recipient);
  const sessionId = latestSessionStep(recipient.steps)?.sessionId;
  const stepId = continuationDefStep(store, recipient, sessionId, untouched)?.id;
  try {
    const identity = workerIdentity(store, root, recipient.id, stepId, home);
    const stepIdentity = identity ? (stepId === undefined ? identity : workerStepIdentity(identity, stepId)) : undefined;
    const runner = stepIdentity?.account.provider ?? recipient.runner;
    if (!runner) throw new DelegationPolicyError('incompatible_state', 'Worker runner identity is unavailable');
    const baseEnv = buildChildEnv({ backend: runner });
    const env = stepIdentity ? { ...baseEnv, ...boundWorkerAccountEnv(stepIdentity.account, baseEnv) } : baseEnv;
    return { runner, profileId: stepIdentity?.account.profileId ?? recipient.agentProfile ?? 'default', env };
  } catch (error) {
    if (error instanceof DelegationPolicyError) throw error;
    throw new DelegationPolicyError('incompatible_state', error instanceof Error ? error.message : 'Worker execution identity is unavailable');
  }
}

async function validateWorkerResumeModel(
  options: WorkerResumePreflightOptions,
  recipient: RunRecord,
  requested: string,
): Promise<string> {
  const { runner, profileId, env } = resolveWorkerResumeTarget(options.store, options.root, options.home, recipient);
  const configuredProvider = await options.readConfiguredProvider(runner, options.root, env);
  let normalized;
  try { normalized = normalizeModelForBackend(runner, requested, { configuredProvider }); }
  catch (error) { throw new DelegationPolicyError('invalid_input', error instanceof Error ? error.message : 'Invalid model'); }
  if (modelConflictsWithRunner(requested, runner)) {
    throw new DelegationPolicyError('invalid_input', `Model "${requested}" is incompatible with ${runner}`);
  }
  // The host catalog says nothing authoritative about a different named account.
  if (options.checkCatalogModel && profileId === 'default') {
    const modelChoices = await options.checkCatalogModel(
      runner,
      requested,
      normalized?.backendModel,
      normalized ? formatModelIdentity(normalized.identity) : undefined,
    );
    if (modelChoices) {
      throw new DelegationPolicyError('invalid_input', `Model "${requested}" is not available for ${runner}`, modelChoices);
    }
  }
  return normalized?.backendModel ?? requested;
}

/**
 * Single worker-resume preflight pipeline shared by `POST /runs/:id/continue` (`server/task-actor-runs.ts`)
 * and `ConversationsService.send` (`features/conversations/service.ts`).
 *
 * Enforces: pre-I/O auth -> workspace/branch verification -> optional default-account model catalog
 * validation -> post-await reauthorization immediately before the caller's synchronous commit.
 */
export async function prepareWorkerResume(options: WorkerResumePreflightOptions): Promise<WorkerResumePreflightResult> {
  const initial = options.checkAuth();
  if (!initial) return {};
  const runGuarded = async <T>(step: () => Promise<T>): Promise<T> => {
    try {
      return await step();
    } catch (error) {
      // Reauthorize before surfacing workspace or catalog details (for example `modelChoices`)
      // so a caller whose permissions were revoked mid-await receives the auth refusal.
      options.checkAuth();
      throw error;
    }
  };
  await runGuarded(() => assertResumableWorkerWorkspace(options.root, initial));
  const requested = options.requestedModel?.trim();
  const model = requested ? await runGuarded(() => validateWorkerResumeModel(options, initial, requested)) : undefined;
  const target = options.checkAuth();
  if (!target) return {};
  return { target, ...(model === undefined ? {} : { model }) };
}
