// real-clock: fixed ISO check-run start times compared as strings; no clock read.
import { expect, it } from 'vitest';
import { CiGithubError, GithubCiClient, replaceSupersededChecks, type GithubCheck, type CiCommandResult } from './github.ts';

/** hearsay-tools/squawk#5425: a cancelled check is checked against every run of its name on the head. */
const head = 'a'.repeat(40);
const identity = { prUrl: 'https://github.com/org/repo/pull/12', repository: 'org/repo', prNumber: 12, headSha: head };
type Context = [type: 'c' | 's', id: number, name: string, workflow: string, status: string, conclusion: string, startedAt: string, link: string, required: boolean, event: string];
const page = (...contexts: Context[]) => JSON.stringify({ head, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', contexts });
const cancelled = (id = 2): Context => ['c', id, 'signal', 'Review signal', 'COMPLETED', 'CANCELLED', '2026-12-12T09:00:00Z', '', false, 'pull_request_review'];
const passing: Context = ['c', 9, 'build', 'CI', 'COMPLETED', 'SUCCESS', '2026-12-12T09:00:00Z', '', true, 'pull_request'];
const extraRuns = (...tuples: string[][]) => JSON.stringify(tuples);
const replacement = ['signal', 'Review signal', 'COMPLETED', 'SUCCESS', '2026-12-12T09:01:00Z', 'https://github.com/org/repo/actions/runs/7/job/8'];

class Client extends GithubCiClient {
  calls: string[][] = [];
  constructor(private readonly checks: string, private readonly extra: () => CiCommandResult, env: NodeJS.ProcessEnv = process.env) { super({ env }); }
  protected override async runCommand(args: string[]): Promise<CiCommandResult> {
    this.calls.push(args);
    return args.some(arg => arg.includes('statusCheckRollup')) ? { code: 0, stdout: this.checks, stderr: '' } : this.extra();
  }
}
const ok = (stdout: string) => (): CiCommandResult => ({ code: 0, stdout, stderr: '' });
const read = (client: Client) => client.readChecks(identity, new AbortController().signal);

it('shows the replacing run that the rollup omits in place of the cancelled row', async () => {
  const client = new Client(page(cancelled(), passing), ok(extraRuns(replacement)));
  expect((await read(client)).checks.map(check => [check.name, check.bucket, check.startedAt, check.link]))
    .toEqual([['signal', 'pass', '2026-12-12T09:01:00Z', 'https://github.com/org/repo/actions/runs/7/job/8'], ['build', 'pass', '2026-12-12T09:00:00Z', '']]);
  const extraCall = client.calls[1]!;
  expect(extraCall).toEqual(expect.arrayContaining(['n0=signal', `sha=${head}`, 'owner=org', 'repo=repo']));
});

it('keeps the cancelled row when no later run replaced it, or the later run was cancelled too', async () => {
  const earlier = ['signal', 'Review signal', 'COMPLETED', 'SUCCESS', '2026-12-12T08:00:00Z', ''];
  const alsoCancelled = ['signal', 'Review signal', 'COMPLETED', 'CANCELLED', '2026-12-12T09:01:00Z', ''];
  for (const runs of [[], [earlier], [alsoCancelled], [['signal', 'Other', 'COMPLETED', 'SUCCESS', '2026-12-12T09:01:00Z', '']]]) {
    const { checks } = await read(new Client(page(cancelled(), passing), ok(extraRuns(...runs))));
    expect(checks.map(check => check.bucket)).toEqual(['cancel', 'pass']);
  }
});

it.each([
  ['a failed command', () => ({ code: 1, stdout: '', stderr: 'HTTP 502' })],
  ['malformed data', ok('{bad')],
  ['a thrown error', () => { throw new CiGithubError('command_failed', 'down', true); }],
])('keeps the cancelled row after %s of the extra read', async (_label, extra) => {
  const { checks } = await read(new Client(page(cancelled(), passing), extra));
  expect(checks.map(check => check.bucket)).toEqual(['cancel', 'pass']);
});

it('reads nothing extra when no row is cancelled or the only cancel is a status context', async () => {
  const none = new Client(page(passing), ok(extraRuns(replacement)));
  await read(none);
  expect(none.calls).toHaveLength(1);
  const status = new Client(page(['s', 0, 'ci/jenkins', '', 'ERROR', '', '', '', false, '']), ok(extraRuns(replacement)));
  await read(status);
  expect(status.calls).toHaveLength(1);
});

it('reads nothing extra in a dry run', async () => {
  const client = new Client(page(cancelled(), passing), ok(extraRuns(replacement)), { ...process.env, HSQ_DRY_RUN: '1' });
  expect((await read(client)).checks.map(check => check.bucket)).toEqual(['cancel', 'pass']);
  expect(client.calls).toHaveLength(1);
});

it('judges a cancelled row over its own rows too, so a later row of another event replaces it', () => {
  const row = (name: string, bucket: GithubCheck['bucket'], startedAt: string, workflow = 'Review signal'): GithubCheck =>
    ({ name, state: bucket, link: '', bucket, workflow, startedAt });
  const rows = [row('signal', 'cancel', '2026-12-12T09:00:00Z'), row('signal', 'pass', '2026-12-12T09:02:00Z'), row('lint', 'cancel', '2026-12-12T09:00:00Z', '')];
  expect(replaceSupersededChecks(rows, [])).toEqual([rows[1], rows[2]]);
});

it('keeps a required check present: its only row, cancelled, becomes the replacing run with the required flag', async () => {
  const required: Context = ['c', 2, 'ci', 'CI', 'COMPLETED', 'CANCELLED', '2026-12-12T09:00:00Z', '', true, 'pull_request'];
  const failedAgain = ['ci', 'CI', 'COMPLETED', 'FAILURE', '2026-12-12T09:01:00Z', ''];
  const running = ['ci', 'CI', 'IN_PROGRESS', '', '2026-12-12T09:02:00Z', ''];
  const failed = await read(new Client(page(required), ok(extraRuns(failedAgain))));
  expect(failed.checks).toMatchObject([{ name: 'ci', bucket: 'fail', required: true }]);
  const pending = await read(new Client(page(required), ok(extraRuns(failedAgain, running))));
  expect(pending.checks).toMatchObject([{ name: 'ci', bucket: 'pending', state: 'IN_PROGRESS', required: true }]);
});
