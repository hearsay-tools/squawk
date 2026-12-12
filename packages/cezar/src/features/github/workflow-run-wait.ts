import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { WaitDeadlineConflict } from '../../ci-wait/errors.ts';
import type { WaitKindRegistration } from '../../workflows/run/wait-kind-registry.ts';
import { BUILT_IN_WAIT_ROWS } from '../../workflows/run/wait-kinds.ts';
import { armWorkflowRun } from './workflow-run-poll.ts';
import { workflowInput, workflowRequest, workflowSummary } from './workflow-run-request.ts';

const { humanOnly: _humanOnly, ...plugin } = BUILT_IN_WAIT_ROWS.plugin;
export const workflowRunWait: WaitKindRegistration = {
  ...plugin, kind: workflowInput.kind, isPlugin: true, requestKinds: [workflowInput.kind],
  inputs: [workflowInput], inputSchema: workflowRequest, answerKind: () => workflowInput.kind,
  lifecycle: { arm: armWorkflowRun },
  failedResult: wait => wait.kind === 'plugin' && wait.result?.outcome !== 'passed',
  deadline: 'required', resolves: [{ trigger: 'GitHub Actions completion, failed job, error or deadline', firedBy: 'watcher' }],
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
