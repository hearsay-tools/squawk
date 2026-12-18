import { expect, it, vi } from 'vitest';
import type { CiCommandResult } from './ci-wait/github.ts';
import { ScriptedGithubCiClient } from './ci-wait/github-client.testkit.ts';
import { workflowRequest } from './workflow-run-request.ts';

it('runs a bounded github.com request and does not echo command errors', async () => {
  const run = vi.fn<() => Promise<CiCommandResult>>()
    .mockResolvedValueOnce({ code: 0, stdout: 'ok', stderr: '' })
    .mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'HTTP 403: private diagnostic' });
  const client = new ScriptedGithubCiClient({ reply: run });
  const signal = new AbortController().signal;
  const path = 'repos/acme/demo/actions/runs';
  await expect(client.readActions(path, '.id', signal, true)).resolves.toBe('ok');
  expect(run).toHaveBeenCalledWith(['api', '--hostname', 'github.com', path, '--paginate', '--jq', '.id | @json'], expect.anything());
  await expect(client.readActions(path, '.id', signal)).rejects.toMatchObject({ code: 'authentication', message: expect.not.stringContaining('private') });
});

it.each([
  {}, { branch: ' ' }, { head_sha: 'abc' }, { branch: 'main', head_sha: 'a'.repeat(40) }, { run_id: true },
  { run_id: 0 }, { run_id: 2, repository: 'acme/.' }, { run_id: 2, repository: 'acme/..' }, { run_id: 2, workflow: 'ci.yml' }, { run_id: 2, until: 'merge' },
  { run_id: 2, timeout_seconds: 7201 }, { branch: 'main', after_run_id: 2 }, { branch: 'main', run_attempt: 2 },
  { branch: 'main', workflow: 1, after_run_id: 1, after_timestamp: 'bad' },
])('rejects incomplete or conflicting Actions targets %j', args => {
  expect(workflowRequest.safeParse({ kind: 'workflow_run', repository: 'acme/demo', ...args }).success).toBe(false);
});

it.each(['-foo', '/foo', 'foo..bar', 'foo/', 'foo@{bar}', 'foo/bar.lock', '.hidden/ref', 'x/.dot', 'foo.', 'a.lock/b', 'a\u007fb', 'a\u0001b'])('rejects invalid branch %j before discovery', branch => {
  expect(workflowRequest.safeParse({ kind: 'workflow_run', repository: 'acme/demo', branch }).success).toBe(false);
});
