// real-clock: drives a real RunManager session and the real watcher; no assertion reads the date.
import '../features/github/boot.testkit.ts';
import '../features/pull-requests/boot.testkit.ts';
import '../features/github/built-in-forges.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { join } from 'node:path';
import { WAIT_KIND } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { describe, expect, it } from 'vitest';
import { acquireCiResources } from '../ci-wait/resources.ts';
import { BOT, githubLoginFixture } from '../core/github-login.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { controlledWire, manager, parent, root, toolGenerationOf, until, useWorkerWaitFixture } from './worker-wait-claude.testkit.ts';

sealTestRunners();

const HEAD = 'a'.repeat(40);

describe('the login of a wait', { timeout: 30_000 }, () => {
  useWorkerWaitFixture({ acquireCiResources });

  it.each([['set', true], ['not set', false]] as const)('is the Cockpit login of the project that waits, also for another repository: %s', async (_name, set) => {
    const f = githubLoginFixture();
    try {
      f.answers('proxied', BOT);
      if (set) f.cockpit({ [root]: 'bot' }, testHome());
      for (const number of [5, 6]) {
        f.reply(`pull/${number} `, { url: `https://github.com/other/repo/pull/${number}`, number, state: 'OPEN', headRefOid: HEAD, mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED' });
      }
      f.reply('$sha:GitObjectID!', { head: HEAD, mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', contexts: [['c', 1, 'test', 'CI', 'IN_PROGRESS', '', '', '', true, 'pull_request']] });
      f.reply('actions/runs/77', { id: 77, run_attempt: 1, status: 'in_progress', conclusion: null, head_sha: HEAD, head_branch: 'main', created_at: '2026-01-01T00:00:00Z' });
      const wire = controlledWire({ firstResultGate: join(root, 'never') });
      const run = await parent();
      await until(wire.initialReceived);
      const register = (request: Parameters<typeof manager.registerWait>[1]) => manager.registerWait(run.id, request, 'squawk_wait', toolGenerationOf(run.id));
      await register({ kind: WAIT_KIND.pr, pr: 'https://github.com/other/repo/pull/5', timeout_seconds: 60 });
      await register({ kind: WAIT_KIND.pr, pr: 'https://github.com/other/repo/pull/6', until: 'merge', timeout_seconds: 60 });
      await register({ kind: 'workflow_run', repository: 'other/repo', run_id: 77, timeout_seconds: 60 } as never);
      const seen = () => f.requests().map(request => request.args).join('\n');
      await until(() => ['pull/5 ', 'pr checks 5 ', 'pull/6 ', 'actions/runs/77'].every(call => seen().includes(call)), seen);
      expect([...new Set(f.requests().map(request => request.folder))]).toEqual([set ? f.configDir : 'host']);
      manager.cancel(run.id);
      await until(() => !manager.isActive(run.id));
    } finally { f.dispose(); }
  });
});
