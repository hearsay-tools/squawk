import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_VIA, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';

beforeEach(() => vi.resetModules());
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

async function runtime() {
  const { runPluginSetup } = await import('../../plugin/api.ts');
  const { default: github } = await import('./index.ts');
  await runPluginSetup(github);
  await import('../pull-requests/boot.testkit.ts');
  const { waitRegistryFixture } = await import('../../workflows/ci-wait-registration.testkit.ts');
  const { flatWaitInputSchema } = await import('../../ci-wait/tool-catalog.ts');
  return { f: waitRegistryFixture(), schema: flatWaitInputSchema().properties };
}

it.each(['repository', 'branch'])('advertises %s without lookahead unsupported by Antigravity', async field => {
  const { schema } = await runtime();
  expect(schema[field]).toMatchObject({ type: 'string', pattern: expect.not.stringContaining('(?!') });
});

it('advertises Actions targets alongside PR waits without changing PR validation', async () => {
  const { f, schema } = await runtime();
  expect(schema.kind).toMatchObject({ enum: expect.arrayContaining(['workflow_run', 'pr']) });
  expect(schema.until).toMatchObject({ enum: expect.arrayContaining(['checks', 'merge', 'completed', 'fail_fast']) });
  expect(schema.run_id).toMatchObject({ type: 'integer' });
  const result = await f.tools().registerWait({ kind: 'workflow_run', repository: 'acme/demo', run_id: 1, branch: 'main' }, WAIT_VIA.squawk_wait, new AbortController().signal);
  expect(result.answer).toMatchObject({ ok: false, code: 'invalid_request' });
});

const target = { kind: 'workflow_run', repository: 'acme/demo', run_id: 42 };
const sha = 'a'.repeat(40);
const run = { id: 42, run_attempt: 1, status: 'completed', conclusion: 'failure', head_sha: sha, head_branch: 'main', created_at: '2026-03-01T10:00:00Z' };
const running = { ...run, status: 'in_progress', conclusion: null };
const jobs = { total_count: 1, jobs: [{ id: 12, name: 'shard 2', conclusion: 'failure', run_attempt: 1 }] };
const page = (...runs: (typeof run | typeof running)[]) => ({ total_count: runs.length, workflow_runs: runs });

async function watch(request: Record<string, unknown>, ...responses: unknown[]) {
  const { f } = await runtime();
  vi.useFakeTimers({ now: 1800000000000, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const { GithubCiClient, CiGithubError } = await import('./ci-wait/github.ts');
  const read = vi.spyOn(GithubCiClient.prototype, 'readActions').mockImplementation(async () => {
    const reply = responses.shift();
    if (reply === 'retry') throw new CiGithubError('query_timeout', 'temporary', true);
    if (reply === 'denied') throw new CiGithubError('authentication', 'private');
    return JSON.stringify(reply);
  });
  const register = (args = {}) => f.tools().registerWait({ ...target, ...request, ...args }, WAIT_VIA.squawk_wait, new AbortController().signal);
  const opened = await register();
  if (!('wait' in opened)) throw new Error(JSON.stringify(opened.answer));
  const id = opened.wait.id;
  const current = () => f.waitById(id)!;
  await vi.advanceTimersByTimeAsync(0);
  return { f, read, register, current, id, answer: opened.answer };
}

it('pins a branch before runs appear, deduplicates and resumes that commit after restart', async () => {
  const { f, read, register, current, id, answer } = await watch({ run_id: undefined, branch: 'cand/v1' },
    { commit: { sha } }, page(), page({ ...run, head_branch: 'cand/v1' }), jobs);
  expect(answer).toMatchObject({ kind: target.kind, open_waits: [{ summary: expect.stringContaining('GitHub Actions') }] });
  expect(read.mock.calls[0]![0]).toContain('/branches/cand%2Fv1');
  expect(current()).toMatchObject({ payload: { sha }, phase: WAIT_PHASE.open });
  expect((await register({ operation_id: answer.operation_id })).answer).toMatchObject({ replayed: true, wait_id: id });
  expect((await register()).answer).toMatchObject({ deduplicated: true, wait_id: id });
  expect((await register({ timeout_seconds: 45 })).answer).toMatchObject({ code: 'duplicate_deadline' });
  const { attentionFields } = await import('../../task-cli/projections.ts');
  expect(attentionFields({ status: RUN_STATUS.waiting, waits: [current()] }).attentionLabel).toContain('waiting on GitHub Actions');
  expect(attentionFields({ status: RUN_STATUS.waiting, waits: [current()] }).attentionLabel).toContain('cand/v1');
  f.restart();
  f.engine.rearm(f.store.getRun(f.run.id)!);
  await vi.advanceTimersByTimeAsync(0);
  expect(read.mock.calls[2]![0]).toContain(`head_sha=${sha}`);
  expect(current()).toMatchObject({ phase: WAIT_PHASE.resolved, result: { outcome: 'failed', runs: [{ run_id: 42, run_attempt: 1, conclusion: 'failure', failed_jobs: ['shard 2'] }] } });
  const { chargesBudget } = await import('../../workflows/waits.ts');
  expect(chargesBudget(current())).toBe(false);
  expect(f.store.getRun(f.run.id)?.agentInputs?.filter(input => input.id === id)).toHaveLength(1);
});

// hearsay-tools/squawk#5866
it('gives a workflow run note back at the wake after a restart', async () => {
  const { f, register, current, id } = await watch({ note: 'first' }, running, { ...run, conclusion: 'success' }, jobs);
  expect(current().note).toBe('first');
  expect((await register({ note: 'publish the release' })).answer).toMatchObject({ wait_id: id, effect: 'applied' });
  expect((await register({ note: undefined })).answer).toMatchObject({ wait_id: id, deduplicated: true });
  expect((await register({ note: 'refused', timeout_seconds: 45 })).answer).toMatchObject({ code: 'duplicate_deadline' });
  f.restart();
  f.engine.rearm(f.store.getRun(f.run.id)!);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(current().phase).toBe(WAIT_PHASE.resolved);
  expect(f.store.getRun(f.run.id)?.agentInputs?.find(input => input.id === id)?.text).toMatch(/\nYour note: publish the release$/);
});

const refusals: [string, Record<string, unknown>, string][] = [
  ['repository', { repository: 'https://secret-value' }, '`repository`: must be owner/repo on GitHub.'],
  ['missing repository', { repository: undefined }, '`repository`: Invalid input: expected string, received undefined.'],
  ['run_id', { run_id: 'secret-value' }, '`run_id`: Invalid input: expected number, received string.'],
  ['head_sha', { run_id: undefined, head_sha: 'secret-value' }, '`head_sha`: must be a full 40-digit commit SHA.'],
  ['branch', { run_id: undefined, branch: 'secret-value..x' }, '`branch`: must be the exact name of one Git branch.'],
  ['workflow', { run_id: undefined, branch: 'main', workflow: 'secret-value' }, '`workflow`: must be a workflow file name, such as ci.yml, or a numeric workflow ID.'],
  ['until', { until: 'secret-value' }, '`until`: Invalid option: expected one of "completed"|"fail_fast".'],
  ['timeout_seconds', { timeout_seconds: 7201 }, '`timeout_seconds`: Too big: expected number to be <=7200.'],
  ['after_timestamp', { run_id: undefined, branch: 'main', workflow: 'ci.yml', after_timestamp: 'secret-value' }, '`after_timestamp`: Invalid ISO datetime.'],
  ['note', { note: 'secret-value'.repeat(50) }, '`note` must be a string of at most 512 characters (every kind).'],
  ['operation_id', { operation_id: 'secret-value' }, '`operation_id` must be a UUID (every kind).'],
  ['two targets', { branch: 'secret-value' }, 'Give exactly one target: `run_id`, `branch` or `head_sha`.'],
  ['no target', { run_id: undefined }, 'Give exactly one target: `run_id`, `branch` or `head_sha`.'],
  ['workflow with run_id', { workflow: 'ci.yml' }, '`workflow`: does not go with `run_id`; use it with `branch` or `head_sha`.'],
  ['run_attempt alone', { run_id: undefined, branch: 'main', run_attempt: 2 }, '`run_attempt`: needs `run_id`.'],
  ['both after fields', { run_id: undefined, branch: 'main', workflow: 'ci.yml', after_run_id: 1, after_timestamp: '2026-03-01T10:00:00Z' }, 'Give `after_run_id` or `after_timestamp`, not both.'],
  ['after without workflow', { run_id: undefined, branch: 'main', after_run_id: 1 }, '`after_run_id` and `after_timestamp` need both `branch` and `workflow`.'],
  ['unknown field', { pr: 'secret-value' }, 'Unknown field "pr": this kind takes repository, run_id, run_attempt, head_sha, branch, workflow, after_run_id, after_timestamp, until, timeout_seconds, note, operation_id.'],
];

// One runtime serves every case: a module graph per case exhausts the test worker's memory.
it('names what is wrong in a refused workflow_run request through the tool socket', async () => {
  const { f } = await runtime();
  const { CiToolController } = await import('../../ci-wait/controller.ts');
  const { callSquawkWait } = await import('../../ci-wait/client.ts');
  const controller = await CiToolController.start();
  try {
    const { env } = controller.provision(f.tools());
    for (const [name, request, message] of refusals) {
      const answer = await callSquawkWait({ ...target, ...request }, env);
      expect(answer, name).toMatchObject({ ok: false, effect: 'refused', code: 'invalid_request', message });
      expect(JSON.stringify(answer), name).not.toContain('secret-value');
    }
    // Very many bad fields still fit the answer: an answer over the limit reads as an unknown outcome.
    const many = Object.fromEntries(Array.from({ length: 140 }, (_, n) => [`field-${n}-${'x'.repeat(80)}`, n]));
    expect(await callSquawkWait({ ...target, ...many }, env)).toMatchObject({ ok: false, code: 'invalid_request', message: expect.stringContaining('Unknown field "field-0-') });
    expect(f.store.getRun(f.run.id)?.waits ?? []).toEqual([]);
  } finally { await controller.close(); }
});

it('ignores a prior attempt and waits for every job by default', async () => {
  const { read, current } = await watch({ run_attempt: 2 }, run, { ...running, run_attempt: 2 }, { ...run, run_attempt: 2, conclusion: 'success' });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(current().phase).toBe(WAIT_PHASE.open);
  expect(read).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(current()).toMatchObject({ result: { outcome: 'passed', runs: [{ run_attempt: 2, conclusion: 'success', failed_jobs: [] }] } });
});

it('reports a failed shard before the run finishes only in fail_fast mode', async () => {
  const { read, current } = await watch({ until: 'fail_fast' }, running, jobs);
  expect(read.mock.calls[1]![0]).toContain('/runs/42/attempts/1/jobs');
  expect(current()).toMatchObject({ result: { outcome: 'failed', runs: [{ status: 'in_progress', conclusion: null, failed_jobs: ['shard 2'] }] } });
});

it('does not settle a commit while another workflow is pending', async () => {
  const other = { ...running, id: 43 };
  const { current } = await watch({ run_id: undefined, head_sha: sha, until: 'completed' }, page(run, other), page(run, { ...run, id: 43, conclusion: 'success' }), jobs);
  expect(current().phase).toBe(WAIT_PHASE.open);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(current()).toMatchObject({ result: { outcome: 'failed', runs: [{ run_id: 42 }, { run_id: 43 }] } });
});

it.each([{ after_timestamp: run.created_at }, { after_run_id: run.id }])('takes the first new run, not a rerun, after $after_timestamp $after_run_id', async after => {
  const later = { ...running, created_at: '2026-03-01T10:01:00Z' };
  const { current, read } = await watch({ run_id: undefined, workflow: 'nightly.yml', branch: 'main', ...after },
    ...('after_run_id' in after ? [run] : []), page({ ...later, id: 45 }, { ...later, id: 43 }, { ...run, run_attempt: 2 }),
    { ...later, id: 43, status: 'completed', conclusion: 'success' });
  expect(read.mock.calls.at(-1)![0]).toContain('/workflows/nightly.yml/runs?');
  expect(current()).toMatchObject({ phase: WAIT_PHASE.open, payload: { selected: 43 } });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read.mock.calls.at(-1)![0]).toMatch(/runs\/43$/);
  expect(current()).toMatchObject({ result: { outcome: 'passed' } });
});

it('retries temporary failures but reports permanent errors without raw diagnostics', async () => {
  const { current } = await watch({}, 'retry', 'denied');
  expect(current().phase).toBe(WAIT_PHASE.open);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(current()).toMatchObject({ result: { outcome: 'error', code: 'authentication' } });
  expect(JSON.stringify(current())).not.toContain('private');
});

it('expires during discovery without claiming success', async () => {
  const { current } = await watch({ run_id: undefined, head_sha: sha, timeout_seconds: 5 }, page());
  await vi.advanceTimersByTimeAsync(5000);
  expect(current()).toMatchObject({ result: { outcome: 'deadline' } });
});

it('stops polling when cancelled', async () => {
  const { f, id, read } = await watch({}, running);
  f.engine.cancel(f.run.id, [id]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledOnce();
});

it('rejects a partial job page rather than silently dropping a failed shard', async () => {
  const { current } = await watch({}, run, { ...jobs, total_count: 2 });
  expect(current()).toMatchObject({ result: { outcome: 'error', code: 'malformed_data' } });
});

it('never accepts a different attempt’s failed jobs', async () => {
  const { current } = await watch({}, { ...run, run_attempt: 2 }, jobs);
  expect(current()).toMatchObject({ result: { outcome: 'error', code: 'malformed_data' } });
});

it('bounds a stalled request by the original deadline and ignores its late answer', async () => {
  let finish!: (value: string) => void;
  const response = new Promise<string>(resolve => { finish = resolve; });
  const { f, read, id, current } = await watch({ timeout_seconds: 31 }, running);
  read.mockReturnValueOnce(response);
  await vi.advanceTimersByTimeAsync(31_000);
  expect(read.mock.calls[1]![2].aborted).toBe(true);
  finish(JSON.stringify(run));
  await vi.advanceTimersByTimeAsync(0);
  expect(current()).toMatchObject({ result: { outcome: 'deadline' } });
  expect(f.store.getRun(f.run.id)?.agentInputs?.filter(input => input.id === id)).toHaveLength(1);
});

it('reports cancellation and failed jobs of a cancelled workflow separately', async () => {
  const { current } = await watch({}, { ...run, conclusion: 'cancelled' }, jobs);
  expect(current()).toMatchObject({ result: { outcome: 'cancelled', runs: [{ conclusion: 'cancelled', failed_jobs: ['shard 2'] }] } });
});

it('limits aggregated job output so it fits the durable agent input', async () => {
  const many = { total_count: 2, jobs: [1, 2].map(id => ({ ...jobs.jobs[0], id, name: 'x'.repeat(26_000) })) };
  const { current } = await watch({ run_id: undefined, head_sha: sha }, page(run, { ...run, id: 45 }), many, many);
  expect(current()).toMatchObject({ result: { outcome: 'error', code: 'output_limit' } });
});

it.each([null, undefined])('uses the attempt endpoint when a job omits its attempt (%s)', async run_attempt => {
  const { current } = await watch({}, run, { ...jobs, jobs: [{ ...jobs.jobs[0], run_attempt }] });
  expect(current()).toMatchObject({ result: { outcome: 'failed', runs: [{ run_attempt: 1, failed_jobs: ['shard 2'] }] } });
});

it.each(['duplicate', 'count'])('retries multi-page %s drift without accepting partial runs', async drift => {
  const passed = { ...run, conclusion: 'success' };
  const { current, read } = await watch({ run_id: undefined, head_sha: sha }, page(), page(passed));
  const first = { ...page(passed), total_count: 2 };
  const second = drift === 'duplicate' ? first : { ...page({ ...passed, id: 43 }), total_count: 3 };
  read.mockResolvedValueOnce(`${JSON.stringify(first)}\n${JSON.stringify(second)}`);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(current().phase).toBe(WAIT_PHASE.open);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(current()).toMatchObject({ result: { outcome: 'passed', runs: [{ run_id: 42 }] } });
});

it('bounds aggregate output in UTF-8 bytes for multibyte job names', async () => {
  const many = { ...jobs, jobs: [{ ...jobs.jobs[0], name: '界'.repeat(12_000) }] };
  const { current } = await watch({ run_id: undefined, head_sha: sha }, page(run, { ...run, id: 45 }), many, many);
  expect(current()).toMatchObject({ result: { outcome: 'error', code: 'output_limit' } });
});

it('confirms multi-page next-run IDs before pinning even when the total stays constant', async () => {
  const next = { ...run, id: 43, conclusion: 'success' };
  const pages = (id: number) => [next, { ...next, id }].map(item => JSON.stringify({ ...page(item), total_count: 2 })).join('\n');
  const { current, read } = await watch({ run_id: undefined, branch: 'main', workflow: 1, after_run_id: 42 }, run, page(), page(next));
  read.mockResolvedValueOnce(pages(44)).mockResolvedValueOnce(pages(45));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(current().phase).toBe(WAIT_PHASE.open);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(current()).toMatchObject({ result: { outcome: 'passed', runs: [{ run_id: 43 }] } });
});

it('retries a failed branch checkpoint without looking up a moving head again', async () => {
  const { current, read, f } = await watch({ run_id: undefined, branch: 'main' }, 'retry', { commit: { sha } }, page({ ...run, conclusion: 'success' }));
  vi.spyOn(f.engine, 'refresh').mockImplementationOnce(() => { throw new Error('store busy'); });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(current().phase).toBe(WAIT_PHASE.open);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read.mock.calls[2]![0]).toContain(`head_sha=${sha}`);
  expect(current()).toMatchObject({ payload: { sha }, result: { outcome: 'passed' } });
});

it('projects open, owed, and settled GitHub Actions wait display rows with external links', async () => {
  const { current, f } = await watch(
    { repository: 'hearsay-tools/squeal', run_id: 49751582274, run_attempt: 2, until: 'fail_fast' },
    { ...running, id: 49751582274, run_attempt: 2 },
    { total_count: 0, jobs: [] },
  );
  const { projectWaitDisplay } = await import('../../workflows/run/wait-display.ts');
  const { makeRunRecord } = await import('@open-mercato/cezar-contract/test-factories.testkit');
  const { makePluginWait } = await import('@open-mercato/cezar-contract/wait-factories.testkit');

  const openWait = current();
  if (openWait.kind !== WAIT_KIND.plugin) throw new Error('expected plugin wait');
  const openDisplay = projectWaitDisplay(makeRunRecord({ id: f.run.id, status: RUN_STATUS.waiting, waits: [openWait] }));
  expect(openDisplay?.open).toEqual([expect.objectContaining({
    id: openWait.id,
    icon: WAIT_KIND.plugin,
    kind: WAIT_KIND.plugin,
    label: 'GitHub Actions',
    detail: 'fail-fast',
    link: {
      kind: 'external',
      label: 'hearsay-tools/squeal · run 49751582274 attempt ≥2',
      url: 'https://github.com/hearsay-tools/squeal/actions/runs/49751582274',
    },
    at: openWait.deadline,
  })]);

  const owedWait = { ...openWait, phase: WAIT_PHASE.resolved, resolvedAt: '2026-12-16T09:00:00Z', result: { outcome: 'passed' } };
  const owedDisplay = projectWaitDisplay(makeRunRecord({ id: f.run.id, status: RUN_STATUS.waiting, waits: [owedWait] }));
  expect(owedDisplay?.open[0]).toMatchObject({
    label: 'GitHub Actions result ready — resuming',
    owed: true,
    link: { url: 'https://github.com/hearsay-tools/squeal/actions/runs/49751582274' },
  });
  expect(owedDisplay?.open[0]?.at).toBeUndefined();

  const failedWait = { ...openWait, phase: WAIT_PHASE.delivered, resolvedAt: '2026-12-16T09:05:00Z',
    result: { outcome: 'failed', runs: [{ run_id: 49751582274, failed_jobs: ['shard 2', 'lint'] }] } };
  const settledFailed = projectWaitDisplay(makeRunRecord({ id: f.run.id, status: RUN_STATUS.running, waits: [failedWait] }));
  expect(settledFailed?.settled).toEqual([expect.objectContaining({
    label: 'GitHub Actions failed', detail: 'failed: shard 2, lint', tone: 'danger', at: '2026-12-16T09:05:00Z',
    link: { kind: 'external', label: 'hearsay-tools/squeal · run 49751582274 attempt ≥2', url: 'https://github.com/hearsay-tools/squeal/actions/runs/49751582274' },
  })]);

  const passedWait = { ...openWait, phase: WAIT_PHASE.delivered, resolvedAt: '2026-12-16T09:06:00Z', result: { outcome: 'passed' } };
  const settledPassed = projectWaitDisplay(makeRunRecord({ id: f.run.id, status: RUN_STATUS.running, waits: [passedWait] }));
  expect(settledPassed?.settled[0]).toMatchObject({ label: 'GitHub Actions passed', tone: 'success', at: '2026-12-16T09:06:00Z' });

  const cancelledOutcomeWait = { ...openWait, phase: WAIT_PHASE.delivered, resolvedAt: '2026-12-16T09:06:30Z',
    result: { outcome: 'cancelled', runs: [{ run_id: 49751582274, failed_jobs: ['shard 2'] }] } };
  const settledCancelledOutcome = projectWaitDisplay(makeRunRecord({ id: f.run.id, status: RUN_STATUS.running, waits: [cancelledOutcomeWait] }));
  expect(settledCancelledOutcome?.settled[0]).toMatchObject({ label: 'GitHub Actions cancelled', detail: 'failed: shard 2', at: '2026-12-16T09:06:30Z' });
  expect(settledCancelledOutcome?.settled[0]?.tone).toBeUndefined();

  const cancelledWait = { ...openWait, phase: WAIT_PHASE.cancelled, cancelledAt: '2026-12-16T09:07:00Z' };
  const settledCancelled = projectWaitDisplay(makeRunRecord({ id: f.run.id, status: RUN_STATUS.running, waits: [cancelledWait] }));
  expect(settledCancelled?.settled[0]).toMatchObject({ label: 'GitHub Actions wait cancelled', at: '2026-12-16T09:07:00Z' });
  expect(settledCancelled?.settled[0]?.tone).toBeUndefined();

  const malformed = makePluginWait({ pluginKind: 'workflow_run', summary: 'GitHub Actions · fallback', payload: {} });
  const fallbackDisplay = projectWaitDisplay(makeRunRecord({ id: f.run.id, status: RUN_STATUS.waiting, waits: [malformed] }));
  expect(fallbackDisplay?.open[0]).toMatchObject({ label: 'GitHub Actions · fallback' });
});

it('builds workflow, commit, and repo Actions URLs when no run_id is known yet', async () => {
  await runtime();
  const { projectWaitDisplay } = await import('../../workflows/run/wait-display.ts');
  const { makeRunRecord } = await import('@open-mercato/cezar-contract/test-factories.testkit');
  const { makePluginWait } = await import('@open-mercato/cezar-contract/wait-factories.testkit');
  const baseTarget = { kind: 'workflow_run', repository: 'acme/demo', until: 'completed', timeout_seconds: 1800 };
  const mkWait = (summary: string, target: Record<string, unknown>, extra: Record<string, unknown> = {}, waitOver: Record<string, unknown> = {}) =>
    makePluginWait({ pluginKind: 'workflow_run', summary, payload: { target: { ...baseTarget, ...target }, ...extra }, ...waitOver });

  const display = projectWaitDisplay(makeRunRecord({ status: RUN_STATUS.waiting, waits: [
    mkWait('GitHub Actions · acme/demo · ci.yml · main', { branch: 'main', workflow: 'ci.yml' }),
    mkWait(`GitHub Actions · acme/demo · ${sha.slice(0, 12)}`, { head_sha: sha }),
    mkWait('GitHub Actions · acme/demo · main', { branch: 'main' }),
  ] }));
  expect(display?.open.map(row => row.link?.kind === 'external' ? row.link.url : undefined)).toEqual([
    'https://github.com/acme/demo/actions/workflows/ci.yml',
    `https://github.com/acme/demo/commit/${sha}`,
    'https://github.com/acme/demo/actions',
  ]);

  const discovered = projectWaitDisplay(makeRunRecord({ status: RUN_STATUS.waiting, waits: [
    mkWait(`GitHub Actions · acme/demo · ci.yml · main @ ${sha.slice(0, 12)}`, { branch: 'main', workflow: 'ci.yml' }, { sha }),
    mkWait('GitHub Actions · acme/demo · next ci.yml · main', { branch: 'main', workflow: 'ci.yml', after_run_id: 100 }),
    mkWait('GitHub Actions · acme/demo · ci.yml · run 205', { branch: 'main', workflow: 'ci.yml', after_run_id: 100 }, { selected: 205 }),
  ] }));
  expect(discovered?.open.map(row => row.link)).toEqual([
    { kind: 'external', label: `acme/demo · ci.yml · main @ ${sha.slice(0, 12)}`, url: 'https://github.com/acme/demo/actions/workflows/ci.yml' },
    { kind: 'external', label: 'acme/demo · next ci.yml · main', url: 'https://github.com/acme/demo/actions/workflows/ci.yml' },
    { kind: 'external', label: 'acme/demo · ci.yml · run 205', url: 'https://github.com/acme/demo/actions/runs/205' },
  ]);

  const settledObserved = mkWait(
    `GitHub Actions · acme/demo · ${sha.slice(0, 12)}`,
    { head_sha: sha },
    {},
    { phase: WAIT_PHASE.delivered, resolvedAt: '2026-12-16T09:10:00Z', result: { outcome: 'passed', runs: [{ run_id: 9001 }] } },
  );
  const settled = projectWaitDisplay(makeRunRecord({ status: RUN_STATUS.running, waits: [settledObserved] }));
  expect(settled?.settled[0]?.link).toEqual({ kind: 'external', label: 'acme/demo · run 9001', url: 'https://github.com/acme/demo/actions/runs/9001' });
});
