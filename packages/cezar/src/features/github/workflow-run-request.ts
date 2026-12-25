import { z } from '@hearsay-tools/squawk/plugin';
import type { WaitInputDescriptor } from '../../workflows/run/wait-kind-registry.ts';
import { clipWaitSummary } from '../../workflows/run/wait-kinds.ts';

const id = z.number().int().positive();
export const commitSha = z.string().regex(/^[a-f0-9]{40}$/i, 'must be a full 40-digit commit SHA').toLowerCase();
// A string that fails the pattern alone reports the pattern's issue, any other value the union's.
const WORKFLOW_RULE = 'must be a workflow file name, such as ci.yml, or a numeric workflow ID';
const workflow = z.union([id, z.string().max(255).regex(/^[^/\\\s]+\.ya?ml$/i, WORKFLOW_RULE)], WORKFLOW_RULE);
const REPOSITORY_RULE = 'must be owner/repo on GitHub';
const BRANCH_RULE = 'must be the exact name of one Git branch';

type TargetFields = { run_id?: number | undefined; run_attempt?: number | undefined; head_sha?: string | undefined; branch?: string | undefined;
  workflow?: string | number | undefined; after_run_id?: number | undefined; after_timestamp?: string | undefined };

/** The rules between fields. Each refusal names the fields it concerns; `path` is the one to change. */
function targetRules(target: TargetFields, ctx: z.RefinementCtx): void {
  const refuse = (message: string, path: string[] = []) => ctx.addIssue({ code: 'custom', path, message });
  if ([target.run_id, target.branch, target.head_sha].filter(value => value !== undefined).length !== 1) refuse('Give exactly one target: `run_id`, `branch` or `head_sha`');
  if (target.run_id && target.workflow) refuse('does not go with `run_id`; use it with `branch` or `head_sha`', ['workflow']);
  if (target.run_attempt && !target.run_id) refuse('needs `run_id`', ['run_attempt']);
  if (target.after_run_id && target.after_timestamp) refuse('Give `after_run_id` or `after_timestamp`, not both');
  if ((target.after_run_id || target.after_timestamp) && !(target.branch && target.workflow)) refuse('`after_run_id` and `after_timestamp` need both `branch` and `workflow`');
}
// Antigravity rejects lookaheads in advertised patterns. Keep exclusions in server-side refinements.
export const workflowRequest = z.object({
  kind: z.literal('workflow_run'), operation_id: z.uuid().optional(),
  repository: z.string().max(141).regex(/^[\w-]+\/[\w.-]+$/, REPOSITORY_RULE)
    .refine(repo => !repo.endsWith('/.') && !repo.endsWith('/..'), REPOSITORY_RULE).toLowerCase(),
  run_id: id.optional(), run_attempt: id.optional(), head_sha: commitSha.optional(),
  branch: z.string().min(1).max(1024).regex(/^[^\s~^:?*[\\]+$/, BRANCH_RULE)
    .refine(ref => !ref.startsWith('-') && !ref.includes('..') && !ref.includes('@{'), BRANCH_RULE)
    .refine(ref => !ref.endsWith('.') && !/\p{Cc}/u.test(ref) && ref !== 'HEAD'
      && ref.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock')), BRANCH_RULE).optional(),
  workflow: workflow.optional(), after_run_id: id.optional(), after_timestamp: z.iso.datetime().optional(),
  until: z.enum(['completed', 'fail_fast']).default('completed'),
  timeout_seconds: z.number().int().min(1).max(7200).default(1800),
}).strict().superRefine(targetRules);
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
