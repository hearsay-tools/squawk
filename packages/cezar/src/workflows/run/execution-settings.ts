import type { Home } from '../../home/home.ts';

import type { ActiveRun } from '../active-run.ts';
import type { DelegationExecutionSettings } from './types.ts';
import { AGENT_MODELS_LOCKED_ERROR } from '../../core/agent-model-policy.ts';
import { buildChildEnv } from '../../core/agent-env.ts';
import type { AgentModelSettings } from '../../core/runner-model-settings.ts';
import { formatModelIdentity } from '../../core/model-identity.ts';
import { modelConflictsWithRunner } from '../../core/model-presets.ts';
import type { WorkerAccountBinding } from '../../core/execution-identity.ts';
import { parseDelegationEffort } from '../../core/effort.ts';
import { DelegationPolicyError } from '../../core/delegation-error.ts';
import { runnerDefinition, resolveRunnerId } from '../../core/runner-registry.ts';
import { atDelegation } from './launch-read-resolver.ts';

type ExecutionSelection = { backend?: string | undefined; model?: string | undefined; effort?: string | undefined; agentProfile?: string };
export type ReadModelSettings = (runner: string, repoRoot: string, env?: NodeJS.ProcessEnv) => Promise<AgentModelSettings>;

export function delegationExecutionSettings(state: Pick<ActiveRun, 'liveSession'> | undefined): DelegationExecutionSettings {
  if (!state?.liveSession.session?.open || !state.liveSession.delegationSettings) throw new DelegationPolicyError('incompatible_state', 'Parent session settings unavailable');
  return structuredClone(state.liveSession.delegationSettings);
}

export async function selectDelegationExecutionSettings(
  repoRoot: string,
  parent: DelegationExecutionSettings,
  selection: { backend?: string | undefined; model?: string | undefined; effort?: string | undefined; agentProfile?: string },
  validateModel: ((settings: DelegationExecutionSettings) => Promise<void>) | undefined,
  home: Home,
  readModelSettings: ReadModelSettings,
): Promise<DelegationExecutionSettings> {
  const runner = selection.backend ?? parent.runner;
  const sameBackend = runner === parent.runner;
  try {
    const { effortPin, locked } = refuseModelLock(repoRoot, parent, selection, sameBackend, home);
    const { accountBinding, env } = await bindAccount(repoRoot, parent, selection, runner, sameBackend, home);
    return await chooseModel(repoRoot, parent, selection, runner, sameBackend, effortPin, locked, accountBinding, env, validateModel, readModelSettings);
  } catch (error) {
    if (error instanceof DelegationPolicyError) throw error;
    throw new DelegationPolicyError('invalid_input', error instanceof Error ? error.message : 'Worker execution selection is unavailable');
  }
}

function refuseModelLock(repoRoot: string, parent: DelegationExecutionSettings, selection: ExecutionSelection, sameBackend: boolean, home: Home) {
  const effortPin = parseDelegationEffort(selection.effort);
  const locked = atDelegation.modelsLocked(repoRoot, process.env, home);
  if (locked && (selection.model !== undefined || effortPin !== undefined || (sameBackend && (parent.model !== undefined || parent.effort !== undefined)))) {
    throw new Error(AGENT_MODELS_LOCKED_ERROR);
  }
  return { effortPin, locked };
}

async function bindAccount(repoRoot: string, parent: DelegationExecutionSettings, selection: ExecutionSelection, runner: string, sameBackend: boolean, home: Home) {
  let accountBinding = parent.accountBinding;
  let env = buildChildEnv({ backend: runner });
  if (!sameBackend || selection.agentProfile !== undefined) {
    const resolved = await atDelegation.resolveProfile(repoRoot, runner, selection.agentProfile, process.env, home);
    if (selection.agentProfile !== undefined && resolved.profile.id !== selection.agentProfile) {
      throw new Error(`Unknown ${runner} account "${selection.agentProfile}"`);
    }
    env = buildChildEnv({ backend: runner, extraEnv: resolved.env });
    accountBinding = atDelegation.captureAccount(resolved.profile, env, resolved.accountHome);
  }
  if (!accountBinding || accountBinding.provider !== runner) throw new Error('Accepted worker account identity is unavailable');
  env = { ...env, ...atDelegation.boundAccountEnv(accountBinding, env) };
  return { accountBinding, env };
}

function stripForeignExtraTools(allowedTools: readonly string[], parentRunner: string, childRunner: string): string[] {
  const parentExtras = runnerDefinition(resolveRunnerId(parentRunner)).extraTools;
  if (parentExtras.length === 0) return [...allowedTools];
  const childExtras = runnerDefinition(resolveRunnerId(childRunner)).extraTools;
  const foreignOnly = parentExtras.filter(tool => !childExtras.includes(tool));
  return foreignOnly.length === 0 ? [...allowedTools] : allowedTools.filter(tool => !foreignOnly.includes(tool));
}

async function chooseModel(repoRoot: string, parent: DelegationExecutionSettings, selection: ExecutionSelection, runner: string, sameBackend: boolean, effortPin: string | undefined, locked: boolean, accountBinding: WorkerAccountBinding, env: NodeJS.ProcessEnv, validateModel: ((settings: DelegationExecutionSettings) => Promise<void>) | undefined, readModelSettings: ReadModelSettings): Promise<DelegationExecutionSettings> {
  const native = await readModelSettings(runner, repoRoot, env);
  const chosen = selection.model ?? (sameBackend ? parent.model : locked ? undefined : native.model);
  const normalized = atDelegation.normalizeModel(runner, chosen, { configuredProvider: native.provider });
  const allowedTools = sameBackend || parent.allowedTools === undefined
    ? parent.allowedTools
    : stripForeignExtraTools(parent.allowedTools, parent.runner, runner);
  const settings = { ...parent, ...(allowedTools === undefined ? {} : { allowedTools }), runner, model: normalized?.backendModel, modelIdentity: normalized ? formatModelIdentity(normalized.identity) : undefined, effort: effortPin ?? (sameBackend ? parent.effort : undefined),
    agentProfile: accountBinding.profileId, accountBinding };
  // A populated catalog gives a useful choice list before the legacy preset fallback rejects.
  await validateModel?.(settings);
  if (chosen && modelConflictsWithRunner(chosen, runner)) throw new Error('Model is incompatible with the selected backend');
  return settings;
}
