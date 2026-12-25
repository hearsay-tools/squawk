import type { RunRecord } from '../runs/store.ts';
import { stepKind } from './types.ts';

type ModelPin = { model?: string | undefined };

/** What can name an agent turn's model. */
export interface TurnModelSources {
  /** The run-level pin, which an accepted Continue also sets. */
  run: ModelPin | undefined;
  /** The definition step the turn runs. */
  step?: ModelPin | undefined;
  /** An owned worker's settings for that step. They are final: no model here means the runner's default. */
  worker?: ModelPin | undefined;
}

/**
 * The authored model of one agent turn, or undefined for the runner's own default. Launch and
 * scheduling both select through this rule (hearsay-tools/squawk#5894).
 */
export function turnModel({ run, step, worker }: TurnModelSources, modelsLocked: boolean): string | undefined {
  if (modelsLocked) return undefined;
  return worker ? worker.model : step?.model ?? run?.model;
}

/**
 * The model of every agent turn a queued run can take. All agent steps count, also those before a
 * `start` cursor: a retry or a Continue can run an earlier step again. A worker's bound workflow
 * holds each step's resolved model (`boundSpawnWorkflow`; a resume override rewrites it). A record
 * saved without its workflow revives a catalog workflow at launch, whose steps may name any model,
 * so its model is unknown.
 */
export function queuedTurnModels(
  run: Pick<RunRecord, 'model' | 'workflowDef' | 'delegation'>,
  modelsLocked: boolean,
): (string | undefined)[] {
  if (!run.workflowDef) return [undefined];
  const agentSteps = run.workflowDef.steps.filter(step => stepKind(step) === 'agent');
  if (!agentSteps.length) return [turnModel({ run }, modelsLocked)];
  const worker = run.delegation?.role === 'worker';
  return agentSteps.map(step => turnModel({ run, step, worker: worker ? step : undefined }, modelsLocked));
}
