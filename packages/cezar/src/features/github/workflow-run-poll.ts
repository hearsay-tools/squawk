import { z } from '@hearsay-tools/squawk/plugin';
import type { WaitWatchContext } from '../../workflows/run/wait-kind-registry.ts';
import { CI_OUTPUT_LIMIT, CI_WATCH_INTERVAL_SECONDS, CiGithubError } from './ci-wait/github.ts';
import { failed, WorkflowRunClient, type ActionsRun } from './workflow-run-client.ts';
import { commitSha, workflowRequest, workflowSummary } from './workflow-run-request.ts';

const payloadSchema = z.object({
  target: workflowRequest, sha: commitSha.optional(), selected: z.number().int().positive().optional(), since: z.iso.datetime().optional(),
});
type Payload = z.infer<typeof payloadSchema>;

class PendingPin extends Error {
  constructor(readonly payload: Payload) { super('Workflow checkpoint not saved'); }
}

function pin(context: WaitWatchContext, payload: Payload): void {
  context.signal.throwIfAborted();
  const wait = context.wait;
  if (wait.kind !== 'plugin') throw new Error('Expected a workflow wait');
  const summary = workflowSummary(payload.target, payload.sha, payload.selected);
  try {
    if (context.refresh(wait, { ...wait, payload, summary }, { restart: false })) return;
  } catch {
    // Keep the first discovered target in memory until the store accepts it or the wait expires.
  }
  throw new PendingPin(payload);
}

async function nextRun(client: WorkflowRunClient, state: Payload, context: WaitWatchContext): Promise<ActionsRun[]> {
  const { after_run_id, after_timestamp } = state.target;
  // Limit discovery to the anchor's creation window, even on a busy branch. IDs break same-second ties.
  if (after_run_id && !state.since) {
    state.since = (await client.run(after_run_id)).created_at;
    pin(context, { ...state });
  }
  const runs = await client.list(undefined, state.since ?? after_timestamp);
  const eligible = runs.filter(run => after_run_id ? run.id > after_run_id : Date.parse(run.created_at) > Date.parse(after_timestamp!));
  const first = eligible.sort((a, b) => after_run_id ? a.id - b.id : Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id)[0];
  if (!first) return [];
  pin(context, { ...state, selected: first.id });
  return [first];
}

async function discover(client: WorkflowRunClient, state: Payload, context: WaitWatchContext): Promise<ActionsRun[]> {
  const { target, selected } = state;
  const id = selected ?? target.run_id;
  if (id) {
    const run = await client.run(id);
    return run.run_attempt < (target.run_attempt ?? 1) ? [] : [run];
  }
  if (target.after_run_id || target.after_timestamp) return nextRun(client, state, context);
  if (target.branch && !state.sha) {
    state.sha = await client.branchHead(target.branch);
    pin(context, state);
  }
  return client.list(state.sha ?? target.head_sha);
}

const complete = (run: ActionsRun) => run.status === 'completed' && run.conclusion !== null;
async function observe(client: WorkflowRunClient, matches: ActionsRun[], fast: boolean) {
  const settled = matches.length > 0 && matches.every(complete);
  if (!settled && !fast) return;
  const runs = [];
  let failure = false;
  for (const run of matches) {
    const inspect = failed(run.conclusion) || run.conclusion === 'cancelled' || !complete(run);
    const failed_jobs = inspect ? await client.failedJobs(run) : [];
    failure ||= complete(run) ? failed(run.conclusion) : failed_jobs.length > 0;
    runs.push({ run_id: run.id, run_attempt: run.run_attempt, head_sha: run.head_sha, status: run.status, conclusion: run.conclusion, failed_jobs });
  }
  if (!settled && !failure) return;
  // Many individually bounded replies can together exceed the durable lifecycle input limit.
  if (Buffer.byteLength(JSON.stringify(runs)) > CI_OUTPUT_LIMIT) return { outcome: 'error', code: 'output_limit' };
  const outcome = failure ? 'failed' : matches.some(run => run.conclusion === 'cancelled') ? 'cancelled' : 'passed';
  return { outcome, runs };
}

async function poll(context: WaitWatchContext, saved: Payload, pending?: Payload) {
  const state = pending ?? saved;
  try {
    if (pending) pin(context, pending);
    const client = new WorkflowRunClient(state.target, context.signal);
    const matches = await discover(client, state, context);
    return await observe(client, matches, state.target.until === 'fail_fast');
  } catch (error) {
    if (error instanceof PendingPin) return error;
    if (!(error instanceof CiGithubError)) return { outcome: 'error', code: 'unavailable' };
    if (error.transient) return;
    return { outcome: 'error', code: error.code === 'inaccessible_pr' ? 'inaccessible_target' : error.code };
  }
}

/** The engine owns one timer. Bound each read by the deadline; between reads, arm the earlier of poll and expiry. */
export function armWorkflowRun(context: WaitWatchContext): void {
  const wait = context.wait;
  if (wait.kind !== 'plugin' || !wait.deadline) return context.resolve({ outcome: 'error', code: 'invalid_request' });
  const deadline = Date.parse(wait.deadline);
  const remaining = () => deadline - Date.now();
  const expire = () => context.resolve({ outcome: 'deadline' });
  let pending: Payload | undefined;
  const tick = async () => {
    if (remaining() <= 0) return expire();
    const parsed = payloadSchema.safeParse(context.wait.kind === 'plugin' && context.wait.payload);
    if (!parsed.success) return context.resolve({ outcome: 'error', code: 'invalid_request' });
    context.armTimer(remaining(), expire);
    const result = await poll(context, parsed.data, pending);
    if (context.signal.aborted) return;
    if (remaining() <= 0) return expire();
    if (result instanceof PendingPin) pending = result.payload;
    else if (result) return context.resolve({ ...result, repository: parsed.data.target.repository });
    else pending = undefined;
    context.armTimer(Math.min(remaining(), CI_WATCH_INTERVAL_SECONDS * 1000), () => void tick());
  };
  void tick();
}
