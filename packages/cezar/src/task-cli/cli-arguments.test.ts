import { productIdentity } from '../home/identity.ts';
import { describe, expect, it } from 'vitest';

import { taskCliArgumentRun, taskCliFixture } from './cli.testkit.ts';

describe('cez task', () => {
  const ctx = taskCliFixture();
  const { last } = ctx;

  describe('argument contract (hearsay-tools/cezarion#2352)', () => {
    const run = taskCliArgumentRun(ctx.io);

    const stringFlags = [
      ['start', 'task-file request-id workflow skill runner backend model effort workspace baseline context context-file for timeout-seconds'],
      ['list', 'status limit'], ['log', 'since max-chars for timeout-seconds'],
      ['wait', 'mode for timeout-seconds'], ['send', 'text-file ask-seq model effort'], ['notify', 'message message-file'], ['result', 'max-chars'],
    ].flatMap(([operation, flags]) => flags!.split(' ').map((flag) => ({ operation: operation!, flag })));

    const booleanFlags = [
      ['start', 'autonomous archive-when-done auto-merge-pr no-worktree no-workers no-messaging wait notify no-notify'],
      ['list', 'all full'], ['status', 'full'], ['log', 'follow'], ['send', 'resume notify'],
      ['notify', 'off'], ['remove', 'discard-work'], ['diff', 'stat'], ['result', 'diff'], ['open', 'no-open'],
    ].flatMap(([operation, flags]) => flags!.split(' ').map((flag) => ({ operation: operation!, flag })));

    it.each(stringFlags)('$operation --$flag needs a string value', async ({ operation, flag }) => {
      expect(await run([operation, `--${flag}`])).toBe(64);
      expect(last()).toMatchObject({
        code: 'invalid_input', error: `${operation}: Option '--${flag} <value>' argument missing`,
        usage: { operations: expect.arrayContaining([{ name: operation, synopsis: expect.stringContaining(`${productIdentity().command} task ${operation}`) }]) },
      });
      expect(ctx.discoveries).toBe(0);
    });

    it.each(booleanFlags)('$operation --$flag refuses a value', async ({ operation, flag }) => {
      expect(await run([operation, `--${flag}=true`])).toBe(64);
      expect(last()).toMatchObject({ code: 'invalid_input', error: `${operation}: Option '--${flag}' does not take an argument` });
      expect(last()).toHaveProperty('usage.operations');
      expect(ctx.discoveries).toBe(0);
    });

    it.each([
      { argv: ['start', 'x', '--for', 'settled'], error: '--for needs --wait' },
      { argv: ['log', 'x', '--for', 'settled'], error: '--for needs --follow' },
      { argv: ['wait', 'a', 'b', '--mode', 'one'], error: '--mode one requires exactly one task id' },
      { argv: ['result', 'x', '--max-chars', '100'], error: '--max-chars needs --diff' },
      { argv: ['start', 'x', '--notify', '--no-notify'], error: '--notify and --no-notify cannot be used together' },
      { argv: ['notify', 'x', '--off', '--message', 'note'], error: '--off takes no note' },
      { argv: ['notify', 'x', '--off', '--message-file', '-'], error: '--off takes no note' },
      { argv: ['notify', 'x', '--message', 'a', '--message-file', '-'], error: 'notify takes the note as an argument or a file, not both' },
      { argv: ['start', 'x', '--skill', 'a', '--workflow', 'quick-task'], error: '--skill and --workflow cannot be used together' },
      { argv: ['start', 'x', '--skill', ' '], error: '--skill must name a skill' },
      { argv: ['start', 'x', '--runner', 'codex', '--backend', 'claude'], error: '--runner codex and --backend claude name different runners; pass one --runner' },
      { argv: ['start', 'x', '--workspace', 'owned', '--no-worktree'], error: '--no-worktree cannot be combined with --workspace owned' },
      { argv: ['start', 'x', '--context', 'a', '--context-file', 'b'], error: 'start takes context as --context or --context-file, not both' },
      { argv: ['start', '--task-file', '-', '--context-file', '-'], error: 'start cannot read both --task-file and --context-file from stdin' },
      { argv: ['send', 'x', 'hi', '--model', 'opus'], error: '--model and --effort need --resume' },
      { argv: ['send', 'x', 'hi', '--effort', 'high'], error: '--model and --effort need --resume' },
    ])('refuses conflicting flags: $error', async ({ argv, error }) => {
      expect(await run(argv, 'note')).toBe(64);
      expect(last()).toMatchObject({ code: 'invalid_input', error, usage: { operations: expect.any(Array) } });
      expect(ctx.discoveries).toBe(0);
      expect(ctx.store.queries.listRuns()).toEqual([]);
    });

    it.each([
      ['wait', 'x', '--until', 'settled'],
      ['start', 'x', '--wait', '--until', 'settled'],
      ['log', 'x', '--follow', '--until', 'settled'],
    ])('rejects removed --until without alias for %j', async (...argv) => {
      expect(await run(argv)).toBe(64);
      expect(last()).toMatchObject({ code: 'invalid_input', error: expect.stringContaining('--until') });
      expect(ctx.discoveries).toBe(0);
    });
  });
});
