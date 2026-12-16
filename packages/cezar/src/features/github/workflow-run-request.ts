import { z } from '@hearsay-tools/squawk/plugin';
import type { WaitInputDescriptor } from '../../workflows/run/wait-kind-registry.ts';
import { clipWaitSummary } from '../../workflows/run/wait-kinds.ts';

const id = z.number().int().positive();
export const commitSha = z.string().regex(/^[a-f0-9]{40}$/i).toLowerCase();
const workflow = z.union([id, z.string().max(255).regex(/^[^/\\\s]+\.ya?ml$/i)]);
// Antigravity rejects lookaheads in advertised patterns. Keep exclusions in server-side refinements.
export const workflowRequest = z.object({
  kind: z.literal('workflow_run'), operation_id: z.uuid().optional(),
  repository: z.string().max(141).regex(/^[\w-]+\/[\w.-]+$/)
    .refine(repo => !repo.endsWith('/.') && !repo.endsWith('/..')).toLowerCase(),
  run_id: id.optional(), run_attempt: id.optional(), head_sha: commitSha.optional(),
  branch: z.string().min(1).max(1024).regex(/^[^\s~^:?*[\\]+$/)
    .refine(ref => !ref.startsWith('-') && !ref.includes('..') && !ref.includes('@{'))
    .refine(ref => !ref.endsWith('.') && !/\p{Cc}/u.test(ref) && ref !== 'HEAD'
      && ref.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'))).optional(),
  workflow: workflow.optional(), after_run_id: id.optional(), after_timestamp: z.iso.datetime().optional(),
  until: z.enum(['completed', 'fail_fast']).default('completed'),
  timeout_seconds: z.number().int().min(1).max(7200).default(1800),
}).strict().refine(target => {
  if ([target.run_id, target.branch, target.head_sha].filter(value => value !== undefined).length !== 1) return false;
  if (target.run_id && target.workflow) return false;
  if (target.run_attempt && !target.run_id) return false;
  if (target.after_run_id && target.after_timestamp) return false;
  return !(target.after_run_id || target.after_timestamp) || !!(target.branch && target.workflow);
});
export type WorkflowRequest = z.infer<typeof workflowRequest>;

export const workflowPayloadSchema = z.object({
  target: workflowRequest,
  sha: commitSha.optional(),
  selected: id.optional(),
  since: z.iso.datetime().optional(),
});
export type WorkflowPayload = z.infer<typeof workflowPayloadSchema>;

export const workflowInput: WaitInputDescriptor = {
  kind: 'workflow_run', order: 10, inputSchema: workflowRequest,
  properties: z.toJSONSchema(workflowRequest, { io: 'input' }).properties ?? {},
  description: '"workflow_run" waits for GitHub Actions without a PR. Supply repository and one of run_id, branch (pins the current commit), or head_sha. until: "completed" (default) or "fail_fast" on a failed job. Timeout 1–7200 seconds, default 1800.',
  descriptions: {
    repository: 'kind "workflow_run": GitHub owner/repo.',
    run_id: 'GitHub Actions run ID. Follows reruns.', run_attempt: 'Minimum attempt for run_id; wait for this rerun to appear.',
    branch: 'Exact Git branch. With workflow and one after_ field, wait for the next new run on it.',
    workflow: 'Optional workflow file name (ci.yml) or numeric ID for branch or head_sha.',
    after_run_id: 'First new branch workflow run after this ID (exclusive).',
    after_timestamp: 'First new branch workflow run created after this UTC timestamp (exclusive).',
  },
};

export function workflowTargetLabel(target: WorkflowRequest, sha?: string, runId?: number): string {
  const attempt = target.run_attempt ? ` attempt ≥${target.run_attempt}` : '';
  const next = target.after_run_id || target.after_timestamp ? 'next ' : '';
  const run = target.run_id ?? runId;
  const ref = run ? `run ${run}${attempt}` : target.branch ?? target.head_sha?.slice(0, 12) ?? 'actions';
  const filter = target.workflow ? `${run ? '' : next}${target.workflow} · ` : '';
  return `${target.repository} · ${filter}${ref}${sha ? ` @ ${sha.slice(0, 12)}` : ''}`;
}

export function workflowSummary(target: WorkflowRequest, sha?: string, selected?: number): string {
  return clipWaitSummary(`GitHub Actions · ${workflowTargetLabel(target, sha, selected)}`);
}
