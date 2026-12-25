import { z } from '@hearsay-tools/squawk/plugin';
import type { ForgeProjectLogin } from '@hearsay-tools/squawk/plugin';
import { CiGithubError, GithubCiClient } from './ci-wait/github.ts';
import { commitSha, type WorkflowRequest } from './workflow-run-request.ts';

const positive = z.number().int().positive();
const runFields = '{id,run_attempt,status,conclusion,head_sha,head_branch,created_at}';
const runSchema = z.object({
  id: positive, run_attempt: positive, status: z.string().min(1),
  conclusion: z.enum(['success', 'neutral', 'skipped', 'cancelled', 'failure', 'timed_out', 'action_required', 'startup_failure', 'stale']).nullable(),
  head_sha: commitSha, head_branch: z.string().nullable(), created_at: z.iso.datetime(),
});
export type ActionsRun = z.infer<typeof runSchema>;
const jobSchema = z.object({ id: positive, run_attempt: positive.nullish(), name: z.string(), conclusion: z.string().nullable() });
const branchSchema = z.object({ commit: z.object({ sha: commitSha }) });

function malformed(): never {
  throw new CiGithubError('malformed_data', 'Invalid GitHub Actions response.');
}
function parse<T>(text: string, schema: z.ZodType<T>): T {
  try { return schema.parse(JSON.parse(text)); } catch { return malformed(); }
}

/** Never report a partial or shifting page set as complete. */
function pages<T extends { id: number }>(text: string, key: string, schema: z.ZodType<T>): T[] {
  const page = z.object({ total_count: z.number().int().nonnegative() }).catchall(z.unknown());
  const list = z.array(schema);
  const results: T[] = [];
  const lines = text.trim().split(/\r?\n/);
  const totals = new Set<number>();
  for (const line of lines) {
    const data = parse(line, page);
    totals.add(data.total_count);
    const items = list.safeParse(data[key]);
    if (!items.success) malformed();
    results.push(...items.data);
  }
  const unique = new Set(results.map(item => item.id)).size;
  if (totals.size !== 1 || !totals.has(results.length) || unique !== results.length) {
    // New runs or jobs can move page boundaries between requests. Never settle on that snapshot.
    throw new CiGithubError('malformed_data', 'Inconsistent GitHub Actions pages.', lines.length > 1);
  }
  return results;
}

export class WorkflowRunClient {
  private readonly client: GithubCiClient;
  private readonly repo: string;
  constructor(private readonly target: WorkflowRequest, private readonly signal: AbortSignal, login?: ForgeProjectLogin) {
    this.client = new GithubCiClient({ login });
    this.repo = `repos/${target.repository}`;
  }

  async branchHead(branch: string): Promise<string> {
    const text = await this.client.readActions(`${this.repo}/branches/${encodeURIComponent(branch)}`, '{commit:{sha:.commit.sha}}', this.signal);
    return parse(text, branchSchema).commit.sha;
  }

  async run(id: number): Promise<ActionsRun> {
    const text = await this.client.readActions(`${this.repo}/actions/runs/${id}`, runFields, this.signal);
    const run = parse(text, runSchema);
    if (run.id !== id) malformed();
    return run;
  }

  async list(sha?: string, since?: string): Promise<ActionsRun[]> {
    const { branch, workflow } = this.target;
    const path = workflow ? `workflows/${encodeURIComponent(workflow)}/runs` : 'runs';
    const query = new URLSearchParams({ per_page: '100' });
    if (branch) query.set('branch', branch);
    if (sha) query.set('head_sha', sha);
    if (since) query.set('created', `>=${since}`);
    const read = () => this.client.readActions(`${this.repo}/actions/${path}?${query}`, `{total_count,workflow_runs:[.workflow_runs[]|${runFields}]}`, this.signal, true);
    const text = await read();
    let runs = pages(text, 'workflow_runs', runSchema);
    // Equal totals do not guarantee a consistent snapshot if one run replaced another.
    if (text.trim().includes('\n')) {
      const confirmed = pages(await read(), 'workflow_runs', runSchema);
      if (confirmed.length !== runs.length || confirmed.some((run, i) => run.id !== runs[i]?.id)) {
        throw new CiGithubError('malformed_data', 'GitHub Actions runs changed between reads.', true);
      }
      runs = confirmed;
    }
    return runs.filter(run => (!sha || run.head_sha === sha) && (!branch || run.head_branch === branch));
  }

  async failedJobs(run: ActionsRun): Promise<string[]> {
    const path = `${this.repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`;
    const text = await this.client.readActions(path, '{total_count,jobs:[.jobs[]|{id,run_attempt,name,conclusion}]}', this.signal, true);
    const jobs = pages(text, 'jobs', jobSchema);
    if (jobs.some(job => job.run_attempt != null && job.run_attempt !== run.run_attempt)) malformed();
    return jobs.filter(job => failed(job.conclusion)).map(job => job.name);
  }
}

export function failed(conclusion: string | null): boolean {
  return ['failure', 'timed_out', 'action_required', 'startup_failure', 'stale'].includes(conclusion ?? '');
}
