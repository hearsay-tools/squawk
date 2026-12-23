import { registeredRunnerId } from '../core/runner-registry.ts';
import type { RunManager } from './run.ts';
import type { DelegationExecutionSettings } from './run/types.ts';
import {
  allowedToolsForStep,
  stepKind,
  type WorkflowDef,
  type WorkflowStepDef,
} from './types.ts';

export type WorkerGrants = { allowedTools?: string[]; bashAllowlist?: string[] };

/** One resolved agent step: what the identity pins and what the public definition carries. */
export type ResolvedSpawnStep = {
  step: WorkflowStepDef;
  settings: DelegationExecutionSettings;
  grants: WorkerGrants;
};

export type SpawnSettingsManager = Pick<RunManager, 'selectDelegationExecutionSettings'>;
type ReadModelSettings = Parameters<RunManager['selectDelegationExecutionSettings']>[3];

/**
 * Intersect authored step grants with parent grants. Unset step grants inherit; unset parent
 * tools use the runner default and unset Bash rules mean unrestricted Bash. Native enforcement
 * remains runner-specific.
 */
export function narrowGrants(
  parent: { allowedTools?: readonly string[]; bashAllowlist?: readonly string[] },
  step: WorkflowStepDef,
  runner: string,
): WorkerGrants {
  const parentTools = step.allowedTools === undefined ? parent.allowedTools : parent.allowedTools ?? allowedToolsForStep(undefined, runner);
  const allowedTools = step.allowedTools === undefined ? parent.allowedTools : step.allowedTools.filter(tool => parentTools!.includes(tool));
  const bashAllowlist = step.bashAllowlist === undefined
    ? parent.bashAllowlist
    : parent.bashAllowlist === undefined
      ? [...step.bashAllowlist]
      : step.bashAllowlist.filter(command => parent.bashAllowlist!.includes(command));
  return {
    ...(allowedTools === undefined ? {} : { allowedTools: [...allowedTools] }),
    ...(bashAllowlist === undefined ? {} : { bashAllowlist: [...bashAllowlist] }),
  };
}

export function stepIdentityFields({ settings, grants }: ResolvedSpawnStep) {
  return {
    account: settings.accountBinding,
    grants,
    ...(settings.model === undefined ? {} : { model: settings.model }),
    ...(settings.effort === undefined ? {} : { effort: settings.effort }),
  };
}

/**
 * Resolve each agent step before acceptance. Step choices override spawn defaults; equal
 * selections share resolution. Bind account, runner, model, effort and narrowed grants together.
 */
export async function resolveSpawnSteps(
  manager: SpawnSettingsManager,
  parentId: string,
  defaults: { runner?: string | undefined; model?: string | undefined; effort?: string | undefined },
  workflow: WorkflowDef,
  validateModel: (step: WorkflowStepDef, settings: DelegationExecutionSettings) => Promise<void>,
  readModelSettings?: ReadModelSettings,
): Promise<ResolvedSpawnStep[]> {
  const cache = new Map<string, Promise<DelegationExecutionSettings>>();
  const resolved: ResolvedSpawnStep[] = [];
  for (const step of workflow.steps) {
    if (stepKind(step) !== 'agent') continue;
    const selection = {
      ...((step.runner ?? defaults.runner) === undefined ? {} : { backend: registeredRunnerId((step.runner ?? defaults.runner)!) }),
      ...((step.model ?? defaults.model) === undefined ? {} : { model: step.model ?? defaults.model }),
      ...((step.effort ?? defaults.effort) === undefined ? {} : { effort: step.effort ?? defaults.effort }),
      ...(step.agentProfile === undefined ? {} : { agentProfile: step.agentProfile }),
    };
    const key = JSON.stringify(selection);
    let pending = cache.get(key);
    if (!pending) {
      pending = manager.selectDelegationExecutionSettings(
        parentId,
        selection,
        settings => validateModel(step, settings),
        readModelSettings,
      );
      cache.set(key, pending);
    }
    const settings = await pending;
    resolved.push({
      step,
      settings,
      grants: narrowGrants(
        {
          ...(settings.allowedTools === undefined ? {} : { allowedTools: settings.allowedTools }),
          ...(settings.bashAllowlist === undefined ? {} : { bashAllowlist: settings.bashAllowlist }),
        },
        step,
        settings.runner,
      ),
    });
  }
  return resolved;
}

/**
 * Build the bound `WorkflowDef` carrying what each agent step resolved to — runner, account,
 * model, effort and the narrowed grants — so public definition and private identity agree.
 */
export function boundSpawnWorkflow(catalog: WorkflowDef, resolvedSteps: ResolvedSpawnStep[]): WorkflowDef {
  const { allowWorkers: _allowWorkers, allowMessaging: _allowMessaging, wakeLimit: _wakeLimit, spawnGrant: _spawnGrant, ...workflow } = catalog;
  return {
    ...workflow,
    steps: catalog.steps.map(step => {
      const entry = resolvedSteps.find(candidate => candidate.step === step);
      if (!entry) return step;
      const { model: _model, effort: _effort, allowedTools: _tools, bashAllowlist: _bash, ...authored } = step;
      return {
        ...authored,
        runner: entry.settings.runner,
        agentProfile: entry.settings.accountBinding!.profileId,
        ...(entry.settings.model === undefined ? {} : { model: entry.settings.model }),
        ...(entry.settings.effort === undefined ? {} : { effort: entry.settings.effort }),
        ...entry.grants,
      };
    }),
  };
}
