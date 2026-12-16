import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { PluginWaitEntry, Wait, WaitDisplayLink, WaitDisplayRow, WaitDisplayTone } from '@hearsay-tools/squawk/plugin/contract';
import { WaitDeadlineConflict } from '../../ci-wait/errors.ts';
import type { WaitDisplayContext, WaitKindRegistration } from '../../workflows/run/wait-kind-registry.ts';
import { BUILT_IN_WAIT_ROWS } from '../../workflows/run/wait-kinds.ts';
import { armWorkflowRun } from './workflow-run-poll.ts';
import { workflowInput, workflowPayloadSchema, workflowRequest, workflowSummary, type WorkflowPayload } from './workflow-run-request.ts';

interface ObservedWorkflowRun {
  run_id?: unknown;
  failed_jobs?: unknown;
}

const SETTLED_LABELS: Record<string, string> = {
  passed: 'GitHub Actions passed',
  failed: 'GitHub Actions failed',
  cancelled: 'GitHub Actions cancelled',
  deadline: 'GitHub Actions wait timed out',
  error: 'GitHub Actions wait unavailable',
};

function observedRunsOf(result: Record<string, unknown> | undefined): ObservedWorkflowRun[] {
  const runs = result?.runs;
  return Array.isArray(runs) ? runs.filter((item): item is ObservedWorkflowRun => typeof item === 'object' && item !== null) : [];
}

function firstObservedRunId(runs: readonly ObservedWorkflowRun[]): number | undefined {
  for (const run of runs) {
    if (typeof run.run_id === 'number' && Number.isInteger(run.run_id) && run.run_id > 0) return run.run_id;
  }
  return undefined;
}

function failedJobNames(runs: readonly ObservedWorkflowRun[]): string[] {
  const names: string[] = [];
  for (const run of runs) {
    if (!Array.isArray(run.failed_jobs)) continue;
    for (const job of run.failed_jobs) {
      if (typeof job === 'string' && job.trim() && !names.includes(job)) names.push(job);
    }
  }
  return names;
}

function workflowDisplayUrl(target: WorkflowPayload['target'], runId: number | undefined, commit: string | undefined): string {
  if (runId) return `https://github.com/${target.repository}/actions/runs/${runId}`;
  if (target.workflow) return `https://github.com/${target.repository}/actions/workflows/${encodeURIComponent(String(target.workflow))}`;
  if (commit) return `https://github.com/${target.repository}/commit/${commit}`;
  return `https://github.com/${target.repository}/actions`;
}

function workflowDisplayLink(payload: WorkflowPayload, observedRunId: number | undefined, clip: WaitDisplayContext['clip']): WaitDisplayLink {
  const { target, sha, selected } = payload;
  const runId = selected ?? target.run_id ?? observedRunId;
  const attempt = target.run_attempt ? ` attempt ≥${target.run_attempt}` : '';
  const next = target.after_run_id || target.after_timestamp ? 'next ' : '';
  const filter = target.workflow ? `${runId ? '' : next}${target.workflow} · ` : '';
  const commit = sha ?? target.head_sha;
  const ref = runId ? `run ${runId}${attempt}` : target.branch ?? commit?.slice(0, 12) ?? 'actions';
  const commitSuffix = sha ? ` @ ${sha.slice(0, 12)}` : '';
  const label = clip(`${target.repository} · ${filter}${ref}${commitSuffix}`);
  return { kind: 'external', label, url: workflowDisplayUrl(target, runId, commit) };
}

function settledTone(wait: PluginWaitEntry, outcome: string | undefined): WaitDisplayTone | undefined {
  if (wait.phase === 'cancelled' || outcome === 'cancelled') return undefined;
  return outcome === 'passed' ? 'success' : 'danger';
}

function workflowRow(
  wait: PluginWaitEntry,
  link: WaitDisplayLink,
  label: string,
  extra: Pick<WaitDisplayRow, 'detail' | 'at' | 'owed' | 'tone'>,
): WaitDisplayRow {
  return {
    id: wait.id, waitId: wait.id, icon: 'plugin', slot: 'plugin-wait-status', kind: 'plugin',
    label, link, ...extra,
  };
}

function describeSettledWorkflowRun(
  wait: PluginWaitEntry,
  observed: readonly ObservedWorkflowRun[],
  link: WaitDisplayLink,
  context: WaitDisplayContext,
): WaitDisplayRow {
  const outcome = typeof wait.result?.outcome === 'string' ? wait.result.outcome : undefined;
  const label = wait.phase === 'cancelled'
    ? 'GitHub Actions wait cancelled'
    : (outcome ? SETTLED_LABELS[outcome] : undefined) ?? 'GitHub Actions wait ended';
  const jobs = outcome === 'failed' ? failedJobNames(observed) : [];
  const detail = jobs.length > 0 ? context.clip(`failed: ${jobs.join(', ')}`) : undefined;
  const at = wait.phase === 'cancelled' ? wait.cancelledAt : wait.resolvedAt;
  const tone = settledTone(wait, outcome);
  return workflowRow(wait, link, context.clip(label), {
    ...(detail ? { detail } : {}),
    ...(at ? { at } : {}),
    ...(tone ? { tone } : {}),
  });
}

function describeOpenWorkflowRun(
  wait: PluginWaitEntry,
  target: WorkflowPayload['target'],
  link: WaitDisplayLink,
  context: WaitDisplayContext,
): WaitDisplayRow {
  const label = context.owed ? context.owedLabel('GitHub Actions result ready') : 'GitHub Actions';
  const detail = !context.owed && target.until === 'fail_fast' ? 'fail-fast' : undefined;
  return workflowRow(wait, link, context.clip(label), {
    ...(detail ? { detail } : {}),
    ...(context.owed ? { owed: true } : wait.deadline ? { at: wait.deadline } : {}),
  });
}

function describeWorkflowRunWait(wait: Wait, context: WaitDisplayContext): WaitDisplayRow[] {
  if (wait.kind !== 'plugin') return [];
  const parsed = workflowPayloadSchema.safeParse(wait.payload);
  if (!parsed.success) return plugin.describe ? plugin.describe(wait, context) : [];
  const observed = observedRunsOf(wait.result);
  const link = workflowDisplayLink(parsed.data, firstObservedRunId(observed), context.clip);
  return [
    context.settled
      ? describeSettledWorkflowRun(wait, observed, link, context)
      : describeOpenWorkflowRun(wait, parsed.data.target, link, context),
  ];
}

const { humanOnly: _humanOnly, ...plugin } = BUILT_IN_WAIT_ROWS.plugin;
export const workflowRunWait: WaitKindRegistration = {
  ...plugin, kind: workflowInput.kind, isPlugin: true, requestKinds: [workflowInput.kind],
  inputs: [workflowInput], inputSchema: workflowRequest, answerKind: () => workflowInput.kind,
  lifecycle: { arm: armWorkflowRun },
  failedResult: wait => wait.kind === 'plugin' && wait.result?.outcome !== 'passed',
  deadline: 'required', resolves: [{ trigger: 'GitHub Actions completion, failed job, error or deadline', firedBy: 'watcher' }],
  displayLastSettled: { order: 15 },
  describe: describeWorkflowRunWait,
  register(request, { now, turnId, via }) {
    const { operation_id: _operation, ...target } = workflowRequest.parse(request);
    return {
      id: randomUUID(), kind: 'plugin', pluginKind: target.kind, source: 'agent', via, turnId,
      registeredAt: new Date(now).toISOString(), phase: 'open', deadline: new Date(now + target.timeout_seconds * 1000).toISOString(),
      summary: workflowSummary(target), payload: { target },
    };
  },
  duplicatePlugin(wait, request) {
    const { operation_id: _operation, timeout_seconds, ...target } = request;
    const { timeout_seconds: kept, ...existing } = workflowRequest.parse(wait.payload.target);
    if (!isDeepStrictEqual(existing, target)) return false;
    if (kept !== timeout_seconds) throw new WaitDeadlineConflict(wait);
    return true;
  },
};
