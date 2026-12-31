import type { ApiRun, RunSummary, WaitDisplay } from '@open-mercato/cezar-contract';
import { cardUiDescriptorSchema, isOpenCardPhase, type CardUiDescriptor } from '@open-mercato/cezar-contract/cards';
import { latestSession } from '@open-mercato/cezar-contract/run-predicates';
import { cardKind, cardKindsSealed } from '../core/card-kind-registry.ts';
import {
  createCockpitPlaces,
  type CockpitTaskListBatch,
  type CockpitTaskRowLabelProject,
} from '../core/cockpit-places/index.ts';
import { currentUsage } from '../core/process-usage.ts';
import { resumeCommand } from '../core/runner-cli.ts';
import { resolveRunnerId, runnerDefinition, runnersSealed } from '../core/runner-registry.ts';
import type { RunLookup } from '../runs/ports.ts';
import type { RunRecord } from '../runs/store.ts';
import { projectWaitDisplay } from '../workflows/run/wait-display.ts';

export const UNREADABLE_RUN_ERROR = `this run could not be read by this Squawk: its record in runs.db does not fit this version (a newer Squawk may have written it). It is left in the database untouched.`;

const cockpitPlaces = createCockpitPlaces();

function withRunSummaryProjections(
  summary: RunSummary,
  batch: CockpitTaskListBatch,
): RunSummary {
  const usage = currentUsage(summary.id);
  return batch.applyToSummary(summary, usage ? { usage } : undefined);
}

export function withLiveUsage(
  summary: RunSummary,
  project?: CockpitTaskRowLabelProject,
  preparedLabels?: CockpitTaskListBatch,
): RunSummary {
  const batch = cockpitPlaces.taskList(preparedLabels ?? project);
  return withRunSummaryProjections(summary, batch);
}

export function withLiveUsageList(
  summaries: readonly RunSummary[],
  project?: CockpitTaskRowLabelProject,
  preparedLabels?: CockpitTaskListBatch,
): RunSummary[] {
  if (summaries.length === 0) return [];
  const batch = cockpitPlaces.taskList(preparedLabels ?? project);
  return summaries.map((summary) => withRunSummaryProjections(summary, batch));
}

export function projectCardUis(run: RunRecord): Record<string, CardUiDescriptor> | undefined {
  if (!run.cards?.length || !cardKindsSealed()) return undefined;
  const cardUis: Record<string, CardUiDescriptor> = {};
  for (const card of run.cards) {
    if (!isOpenCardPhase(card.phase)) continue;
    const def = cardKind(card.kind);
    if (!def) continue;
    const parsedInput = def.inputSchema.safeParse(card.payload);
    if (!parsedInput.success) continue;
    try {
      const ui = def.describeUi(parsedInput.data, { run, card });
      const validated = cardUiDescriptorSchema.safeParse(ui);
      if (validated.success) cardUis[card.id] = validated.data;
    } catch {
      // Omit broken descriptor so one bad card never breaks run projection.
    }
  }
  return Object.keys(cardUis).length > 0 ? cardUis : undefined;
}

/** A record as any reader outside the store may see it: without its pending links, which the
 *  candidate lists hold too. */
export function publicRun(run: RunRecord): Omit<RunRecord, 'pendingReferences'> {
  const { pendingReferences: pending, ...rest } = run;
  if (!pending) return rest;
  const { referencedPrCandidates, referencedIssueCandidates, ...others } = rest;
  const prs = referencedPrCandidates?.filter((url) => url !== pending.pr?.url);
  const issues = referencedIssueCandidates?.filter((url) => url !== pending.issue?.url);
  return { ...others, ...(prs?.length ? { referencedPrCandidates: prs } : {}), ...(issues?.length ? { referencedIssueCandidates: issues } : {}) };
}

export function withCardUis(
  run: RunRecord,
  store?: RunLookup,
): Omit<RunRecord, 'pendingReferences'> & { cardUis?: Record<string, CardUiDescriptor>; waitDisplay?: WaitDisplay } {
  const cardUis = projectCardUis(run);
  const waitDisplay = store ? projectWaitDisplay(run, store) : undefined;
  return {
    ...publicRun(run),
    ...(cardUis ? { cardUis } : {}),
    ...(waitDisplay ? { waitDisplay } : {}),
  };
}

export function withUsage(run: RunRecord, finishBlocked?: string | null, store?: RunLookup): ApiRun {
  const usage = currentUsage(run.id);
  const { sessionId, backend } = latestSession(run);
  // An unsealed runner registry has no opinion, as in `savedRunnerId`.
  const runner = runnersSealed() ? resolveRunnerId(backend) : undefined;
  const command = runner && sessionId ? resumeCommand(runner, sessionId) : null;
  const cardUis = projectCardUis(run);
  const waitDisplay = store ? projectWaitDisplay(run, store) : undefined;
  return {
    ...publicRun(run),
    ...(usage ? { usage } : {}),
    ...(command ? { cliResumeCommand: command } : {}),
    ...(runner && runnerDefinition(runner).cli.interactive === false ? { cliHandoff: false as const } : {}),
    ...(finishBlocked !== undefined ? { finishBlocked } : {}),
    ...(cardUis ? { cardUis } : {}),
    ...(waitDisplay ? { waitDisplay } : {}),
  };
}
