import type { ProviderStatusResponse } from '@open-mercato/cezar-contract/workspace';
import { latestSessionStep } from '@open-mercato/cezar-contract/run-predicates';

import { buildChildEnv } from '../core/agent-env.ts';
import { DelegationPolicyError } from '../core/delegation-error.ts';
import { boundWorkerAccountEnv, continuationDefStep, workerIdentity, workerStepIdentity } from '../core/execution-identity.ts';
import { formatModelIdentity, normalizeModelForBackend } from '../core/model-identity.ts';
import { modelConflictsWithRunner } from '../core/model-presets.ts';
import { registeredRunners, runnerDefinition } from '../core/runner-registry.ts';
import type { ModelChoices, DiscoveredRunners } from '@open-mercato/cezar-contract';
import type { RunnerModelCatalog } from '../core/runner-model-catalog.ts';
import type { Home } from '../home/home.ts';
import type { RunRecord, RunStore } from '../runs/store.ts';
import { isUntouchedCancelledRun } from '../workflows/run/run-guards.ts';

export interface HostDiscovery {
  models: Pick<RunnerModelCatalog, 'get'>;
  providers(): Promise<ProviderStatusResponse>;
}

export function discoveredRunners(status: ProviderStatusResponse): DiscoveredRunners {
  return { scope: 'host-default-account', runners: status.providers.map(({ provider, profileId: _profileId, ...row }) => ({ runner: provider, ...row })) };
}

/** A fresh nonempty host catalog can disprove an explicit selection; unavailable data cannot. */
export async function missingModelChoices(source: HostDiscovery, runner: string, model: string, effectiveModel?: string, modelIdentity?: string): Promise<ModelChoices | undefined> {
  if (runnerDefinition(runner).models.catalogAtAdmission === false) return;
  // Reuse account-aware normalization from execution selection, including custom providers.
  // Compare complete IDs only: never strip another runner's provider prefix speculatively.
  const ids = new Set([model, effectiveModel, modelIdentity].filter((id): id is string => id !== undefined));
  const catalog = await source.models.get(runner);
  if (catalog.source === 'unavailable' || catalog.stale || !catalog.models.length || catalog.models.some(row => ids.has(row.id))) return;
  const alternatives = await Promise.all(registeredRunners().filter(definition => definition.models.catalogAtAdmission !== false).map(({ id }) => id).filter(id => id !== runner).map(async id => {
    const other = await source.models.get(id);
    return other.source !== 'unavailable' && !other.stale && other.models.some(row => ids.has(row.id)) ? id : undefined;
  }));
  return { runner, requestedModel: model, availableModels: catalog.models, otherRunners: alternatives.filter((id): id is string => id !== undefined) };
}

function resolveWorkerResumeTarget(
  store: RunStore,
  root: string,
  home: Home,
  recipient: RunRecord,
) {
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

/** Validate and normalize a same-runner resume model override against the host default catalog when bound to the default account. */
export async function validateWorkerResumeModel(params: {
  store: RunStore;
  root: string;
  home: Home;
  recipient: RunRecord;
  requested: string;
  discovery: HostDiscovery | undefined;
  readConfiguredProvider: (runner: string, root: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>;
}): Promise<string> {
  const { runner, profileId, env } = resolveWorkerResumeTarget(params.store, params.root, params.home, params.recipient);
  const configuredProvider = await params.readConfiguredProvider(runner, params.root, env);
  let normalized;
  try { normalized = normalizeModelForBackend(runner, params.requested, { configuredProvider }); }
  catch (error) { throw new DelegationPolicyError('invalid_input', error instanceof Error ? error.message : 'Invalid model'); }
  if (modelConflictsWithRunner(params.requested, runner)) {
    throw new DelegationPolicyError('invalid_input', `Model "${params.requested}" is incompatible with ${runner}`);
  }
  // The host catalog says nothing authoritative about a different named account.
  if (params.discovery && profileId === 'default') {
    const modelChoices = await missingModelChoices(
      params.discovery,
      runner,
      params.requested,
      normalized?.backendModel,
      normalized ? formatModelIdentity(normalized.identity) : undefined,
    );
    if (modelChoices) {
      throw new DelegationPolicyError('invalid_input', `Model "${params.requested}" is not available for ${runner}`, modelChoices);
    }
  }
  return normalized?.backendModel ?? params.requested;
}
