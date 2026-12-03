import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { describe, expect, it, vi } from 'vitest';

import { taskCliArgumentRun, taskCliFixture } from './cli.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';

sealTestRunners(claudeRunner);

describe('cez task', () => {
  const ctx = taskCliFixture();
  const { last, start } = ctx;

  describe('argument contract (hearsay-tools/cezarion#2352)', () => {
    const run = taskCliArgumentRun(ctx.io);

    const integers = [
      { argv: ['list'], flag: 'limit', max: 1_000 },
      { argv: ['log', 'x'], flag: 'max-chars', max: 1_000_000 },
      { argv: ['result', 'x', '--diff'], flag: 'max-chars', max: 200_000 },
      { argv: ['wait', 'x'], flag: 'timeout-seconds', max: 1_800 },
      { argv: ['start', 'x', '--wait'], flag: 'timeout-seconds', max: 1_800 },
      { argv: ['log', 'x', '--follow'], flag: 'timeout-seconds', max: 1_800 },
    ];

    it.each(integers.flatMap((row) => ['0', '-1', '1.5', 'x', '', String(row.max + 1)].map((value) => ({ ...row, value }))))(
      'refuses $flag=$value before discovery for $argv', async ({ argv, flag, max, value }) => {
        expect(await run([...argv, `--${flag}=${value}`])).toBe(64);
        expect(last()).toMatchObject({ code: 'invalid_input', error: `--${flag} must be an integer from 1 to ${max}`, usage: { operations: expect.any(Array) } });
        expect(ctx.discoveries).toBe(0);
      },
    );

    it.each(['-1', '1.5', 'x', ''])('refuses non-integer --since=%s before discovery', async (value) => {
      expect(await run(['log', 'x', `--since=${value}`])).toBe(64);
      expect(last()).toMatchObject({ code: 'invalid_input', error: '--since must be a non-negative integer', usage: { operations: expect.any(Array) } });
      expect(ctx.discoveries).toBe(0);
    });

    it.each([
      { argv: ['wait', 'x', '--mode', 'some'], error: '--mode must be one of one, any, all' },
      { argv: ['wait', 'x', '--for', 'later'], error: '--for must be one of attention, settled' },
      { argv: ['wait', 'x', '--for', 'message'], error: '--for must be one of attention, settled' },
      { argv: ['wait', 'x', '--for', ''], error: '--for must be one of attention, settled' },
      { argv: ['wait', 'x', '--for', 'attention,later'], error: '--for must be one of attention, settled' },
      { argv: ['start', 'x', '--wait', '--for', 'later'], error: '--for must be one of attention, settled' },
      { argv: ['log', 'x', '--follow', '--for', 'later'], error: '--for must be one of attention, settled' },
    ])('refuses an unknown choice for $argv', async ({ argv, error }) => {
      expect(await run(argv)).toBe(64);
      expect(last()).toMatchObject({ code: 'invalid_input', error, usage: { operations: expect.any(Array) } });
      expect(ctx.discoveries).toBe(0);
    });

    it('ignores an unused start timeout when --wait is absent', async () => {
      expect(await run(['start', 'no wait', '--timeout-seconds', '0'])).toBe(0);
      expect(ctx.store.getRun(last().id as string)?.task).toBe('no wait');
      expect(last()).toMatchObject({ created: true, status: RUN_STATUS.queued });
    });

    it('defaults wait mode to any (exit 0 when any matched run succeeded) and supports --mode all and --mode one', async () => {
      const done = await start('done');
      const failed = await start('failed');
      setRunStatus(ctx.store, done, RUN_STATUS.done);
      setRunStatus(ctx.store, failed, RUN_STATUS.failed);
      // Default mode is `any`: both done and failed match, so exit 0 because not every matched run failed.
      expect(await run(['wait', done, failed, '--timeout-seconds', '1800'])).toBe(0);
      expect(last()).toMatchObject({ for: ['attention'], timedOut: false, runs: [
        { id: done, status: RUN_STATUS.done, matched: true },
        { id: failed, status: RUN_STATUS.failed, matched: true },
      ] });
      // Explicit --mode all requires every run to succeed -> exit 1 when one failed.
      expect(await run(['wait', done, failed, '--mode', 'all', '--timeout-seconds', '1800'])).toBe(1);
      // Explicit --mode one accepts exactly one id.
      expect(await run(['wait', done, '--mode', 'one', '--timeout-seconds', '1800'])).toBe(0);
      expect(last()).toMatchObject({ for: ['attention'], timedOut: false, runs: [{ id: done, status: RUN_STATUS.done, matched: true }] });
    });

    it.each([
      { flags: ['--for', 'attention'], expected: ['attention'] },
      { flags: ['--for', 'settled'], expected: ['settled'] },
      { flags: ['--for', 'attention,settled'], expected: ['attention', 'settled'] },
      { flags: ['--for', 'attention', '--for', 'settled'], expected: ['attention', 'settled'] },
    ])('accepts wait $flags without a dependent flag', async ({ flags, expected }) => {
      const id = await start();
      setRunStatus(ctx.store, id, RUN_STATUS.done);
      expect(await run(['wait', id, ...flags, '--mode', 'any', '--timeout-seconds', '1800'])).toBe(0);
      expect(last()).toMatchObject({ for: expected, timedOut: false, runs: [{ id, status: RUN_STATUS.done, matched: true }] });
    });

    it('accepts start --wait --for settled after the cockpit finishes the run', async () => {
      const fetch = globalThis.fetch;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        const response = await fetch(url, init);
        if (String(url) === `${ctx.cockpit.api}/runs` && init?.method === 'POST') {
          const created = await response.clone().json() as { id: string };
          setRunStatus(ctx.store, created.id, RUN_STATUS.done);
        }
        return response;
      });
      try {
        expect(await run(['start', 'finish now', '--wait', '--for', 'settled', '--timeout-seconds', '1800'])).toBe(0);
        expect(last()).toMatchObject({ status: RUN_STATUS.done, created: true, for: ['settled'], timedOut: false });
      } finally { fetchSpy.mockRestore(); }
    });

    it.each([
      { flags: ['--for', 'attention'], expected: ['attention'] },
      { flags: ['--for', 'settled'], expected: ['settled'] },
      { flags: ['--for', 'attention,settled'], expected: ['attention', 'settled'] },
    ])('accepts log --follow $flags and inclusive numeric limits', async ({ flags, expected }) => {
      const id = await start();
      ctx.store.eventLog.appendEvent(id, { type: 'text', text: 'visible log line' });
      setRunStatus(ctx.store, id, RUN_STATUS.done);
      const offset = ctx.out.length;
      expect(await run(['log', id, '--follow', ...flags, '--since', '0', '--max-chars', '1000000', '--timeout-seconds', '1800'])).toBe(0);
      expect(ctx.out.slice(offset).join('\n')).toContain('visible log line');
      expect(last()).toMatchObject({ id, status: RUN_STATUS.done, for: expected, timedOut: false });
    });

    it('forwards model and effort with the selected workflow', async () => {
      expect(await run(['start', 'x', '--workflow', 'quick-task', '--model', 'chosen-model', '--effort', 'high'])).toBe(0);
      expect(ctx.store.getRun(last().id as string)).toMatchObject({ workflow: 'quick-task', model: 'chosen-model', effort: 'high' });
    });

    it('requests per-file diff counts with --stat', async () => {
      execFileSync('git', ['init', ctx.harness.repoRoot]);
      writeFileSync(join(ctx.harness.repoRoot, '.git/info/exclude'), '.ai/\n');
      execFileSync('git', ['-C', ctx.harness.repoRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'base']);
      expect(await run(['start', 'diff task', '--no-worktree'])).toBe(0);
      const id = last().id as string;
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      try {
        expect(await run(['diff', id, '--stat'])).toBe(0);
        expect(fetchSpy.mock.calls.map(([url]) => String(url))).toEqual([`${ctx.cockpit.api}/runs/${id}/changes`]);
        expect(last()).toMatchObject({ id, stat: { adds: 0, dels: 0, files: 0 }, files: [] });
        expect(last()).not.toHaveProperty('diff');
      } finally { fetchSpy.mockRestore(); }
    });

    it('uses the final repeated string flag and accepts repeated boolean flags', async () => {
      expect(await run(['start', 'x', '--model', 'first', '--model', 'last', '--autonomous', '--autonomous'])).toBe(0);
      expect(ctx.store.getRun(last().id as string)).toMatchObject({ model: 'last', autonomous: true });
    });

    it.each(['1', '1000'])('accepts inclusive list limit %s and trims status entries', async (limit) => {
      const id = await start();
      expect(await run(['list', '--limit', limit, '--status', ' done, , queued, '])).toBe(0);
      expect(last()).toMatchObject({ total: 1, runs: [{ id }] });
    });
  });
});
