import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { githubForge, parseGithubPullRequestUrl } from './github-forge.ts';

const remote = { host: 'github.com', owner: 'acme', repo: 'demo' };
const identity = { ...remote, number: 7 };

describe('the GitHub forge definition (hearsay-tools/squawk#4471)', () => {
  it('matches github.com only', () => {
    expect(githubForge.matchRemote(remote)).toBe(true);
    expect(githubForge.matchRemote({ ...remote, host: 'git.example.com' })).toBe(false);
    expect(githubForge.matchRemote({ ...remote, host: 'github.com:8443' })).toBe(false);
  });

  it.each([
    ['https://github.com/acme/demo/pull/7', identity],
    ['https://github.com/acme/demo/pull/7/', identity],
    ['https://GitHub.com/acme/demo/pull/7', identity],
    ['https://github.com/acme/demo/pulls/7', null],
    ['https://github.com/acme/demo/issues/7', null],
    ['https://github.com/acme/demo/pull/0', null],
    ['http://github.com/acme/demo/pull/7', null],
    ['https://github.com:8443/acme/demo/pull/7', null],
    ['https://user@github.com/acme/demo/pull/7', null],
    ['https://git.example.com/acme/demo/pull/7', null],
    ['not a url', null],
  ])('parses %s', (url, expected) => {
    expect(parseGithubPullRequestUrl(url)).toEqual(expected);
    expect(githubForge.parsePullRequestUrl(url)).toEqual(expected);
  });

  it('supplies every optional PR wait member (hearsay-tools/squawk#4474)', () => {
    for (const member of ['resolvePullRequest', 'readMergeState', 'readChecks', 'watchChecks', 'workflowRuns', 'mergeProgress', 'requiredContexts', 'readLifecycle', 'readFeedback'] as const) {
      expect(githubForge[member], member).toBeTypeOf('function');
    }
  });

  it('builds the PR web URL and the project web URLs', () => {
    expect(githubForge.pullRequestUrl(identity)).toBe('https://github.com/acme/demo/pull/7');
    const client = githubForge.open({ repoRoot: '/repo', remote });
    expect(client.webUrl('repo', 'x')).toBe('https://github.com/acme/demo');
    expect(client.webUrl('pr', 7)).toBe('https://github.com/acme/demo/pull/7');
  });
});

describe('the GitHub forge through gh', () => {
  let dir: string;
  let argsFile: string;

  /** A `gh` first on PATH that records its arguments and answers `pr create` and `pr view`. */
  function fakeGh(createExit = 0): void {
    writeFileSync(join(dir, 'gh'), `#!/bin/sh
printf '%s\\n' "$@" > '${argsFile}'
case "$1 $2" in
  "pr create")
    if [ ${createExit} -ne 0 ]; then echo 'HTTP 401: please log in' >&2; exit ${createExit}; fi
    echo 'https://github.com/acme/demo/pull/12' ;;
  "pr view") echo '{"state":"MERGED","headRefOid":"${'a'.repeat(40)}","headRefName":"feature","baseRefName":"main","mergedAt":"2026-11-28T10:00:00Z"}' ;;
esac
`, { mode: 0o755 });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hsq-github-forge-'));
    argsFile = join(dir, 'args');
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('HSQ_DRY_RUN', '0');
    // Only Date: gh is a real child process, so its timers stay real.
    vi.useFakeTimers({ now: Date.parse('2026-11-28T12:00:00Z'), toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates a PR for a pushed branch and returns its URL', async () => {
    fakeGh();
    const client = githubForge.open({ repoRoot: dir, remote });
    await expect(client.createPullRequest({ branch: 'cez/1', base: 'main', title: 'Title', body: 'Body', draft: true }))
      .resolves.toEqual({ ok: true, url: 'https://github.com/acme/demo/pull/12' });
    expect(readFileSync(argsFile, 'utf8').trim().split('\n'))
      .toEqual(['pr', 'create', '--repo', 'github.com/acme/demo', '--draft', '--head', 'cez/1', '--base', 'main', '--title', 'Title', '--body', 'Body']);
  });

  it('leaves out --draft and --base when the input does not ask for them', async () => {
    fakeGh();
    const client = githubForge.open({ repoRoot: dir, remote });
    await client.createPullRequest({ branch: 'cez/1', title: 'T', body: 'B', draft: false });
    expect(readFileSync(argsFile, 'utf8').trim().split('\n')).toEqual(['pr', 'create', '--repo', 'github.com/acme/demo', '--head', 'cez/1', '--title', 'T', '--body', 'B']);
  });

  it('answers a gh failure as an error and does not throw', async () => {
    fakeGh(1);
    const client = githubForge.open({ repoRoot: dir, remote });
    await expect(client.createPullRequest({ branch: 'cez/1', title: 'T', body: 'B', draft: true }))
      .resolves.toEqual({ ok: false, error: 'gh pr create failed — HTTP 401: please log in (try `gh auth login`)' });
  });

  it('reads the PR state, head and base from its URL', async () => {
    fakeGh();
    await expect(githubForge.readPullRequest(identity)).resolves.toEqual({
      state: 'merged', headSha: 'a'.repeat(40), headRef: 'feature', baseRef: 'main', mergedAt: '2026-11-28T10:00:00Z',
    });
    expect(readFileSync(argsFile, 'utf8').trim().split('\n'))
      .toEqual(['pr', 'view', 'https://github.com/acme/demo/pull/7', '--json', 'state,headRefOid,headRefName,baseRefName,mergedAt']);
  });
});

describe('GitHub login environment', () => {
  it('clears host credentials and sets a checkout author from the verified identity', () => {
    const environment = githubForge.login!.environment('/tmp/gh-agent', '/repo', 'direct')
    expect(environment.env.GH_CONFIG_DIR).toBe('/tmp/gh-agent')
    expect(environment.env.GH_HOST).toBeUndefined()
    expect(environment.env.GH_TOKEN).toBe('')
    expect(environment.env.GIT_AUTHOR_NAME).toBeUndefined()
    const keys = Object.keys(environment.env).filter(key => key.startsWith('GIT_CONFIG_KEY_')).map(key => environment.env[key])
    expect(keys).toContain('credential.helper')
    expect(keys).toContain('credential.https://github.com.username')
    expect(keys).toContain('url.https://github.com/.insteadOf')
    const values = Object.keys(environment.env).filter(key => key.startsWith('GIT_CONFIG_VALUE_')).map(key => environment.env[key]);
    expect(values).toContain('ssh://git@github.com:22/');
  })
})
