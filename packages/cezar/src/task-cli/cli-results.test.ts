import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { randomUUID } from 'node:crypto';
import { readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { join, resolve } from 'node:path';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makeHumanWait } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { describe, expect, it, vi } from 'vitest';
import { runTaskCommand, taskHelp } from './cli.ts';
import { taskCliFixture } from './cli.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { codexRunner } from '../runners/codex/definition.ts';

sealTestRunners(claudeRunner, codexRunner);
describe('cez task', () => {
  const ctx = taskCliFixture();
  const { io, run, last, start } = ctx;
  describe('command results (hearsay-tools/cezarion#2353)', () => {

/** Replace only the response under test; other requests reach the real cockpit. */
    const respond = (suffix: string, data: unknown, status = 200) => {
      const fetch = globalThis.fetch;
      return vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
        String(url) === `${ctx.cockpit.api}${suffix}`
          ? Promise.resolve(Response.json(data, { status })) : fetch(url, init));
    };

    it.each([
      { argv: ['status', 'target'], suffix: '/runs/target', what: 'run' },
      { argv: ['list', '--full'], suffix: '/runs', what: 'run list' },
      { argv: ['start', 'task'], suffix: '/runs', what: 'start' },
      { argv: ['send', 'target', 'text'], suffix: '/runs/target/messages', what: 'message' },
      { argv: ['stop', 'target'], suffix: '/runs/target/cancel', what: 'cancel' },
      { argv: ['finish', 'target'], suffix: '/runs/target/finish', what: 'finish' },
      { argv: ['archive', 'target'], suffix: '/runs/target/archive', what: 'archive' },
      { argv: ['archive-finished'], suffix: '/runs/archive-finished', what: 'archive-finished' },
      { argv: ['diff', 'target', '--stat'], suffix: '/runs/target/changes', what: 'changes' },
      { argv: ['diff', 'target'], suffix: '/runs/target/diff', what: 'diff' },
      { argv: ['result', 'target'], suffix: '/runs/target/result', what: 'result' },
    ])('refuses a malformed $what response', async ({ argv, suffix, what }) => {
      const spy = respond(suffix, {});
      try {
        expect(await run(argv)).toBe(2);
        expect(last()).toEqual({ code: 'unavailable', error: `cockpit returned an unexpected ${what} response` });
      } finally { spy.mockRestore(); }
    });

    it.each([
      { argv: ['list', '--full'], suffix: '/runs' },
      { argv: ['stop', 'target'], suffix: '/runs/target/cancel' },
      { argv: ['archive-finished'], suffix: '/runs/archive-finished' },
      { argv: ['diff', 'target', '--stat'], suffix: '/runs/target/changes' },
      { argv: ['diff', 'target'], suffix: '/runs/target/diff' },
      { argv: ['result', 'target'], suffix: '/runs/target/result' },
    ])('passes the cockpit refusal through for $argv', async ({ argv, suffix }) => {
      const spy = respond(suffix, { error: 'operation refused' }, 403);
      try {
        expect(await run(argv)).toBe(2);
        expect(last()).toEqual({ code: 'refused', status: 403, error: 'operation refused' });
      } finally { spy.mockRestore(); }
    });

    it('prints successful finish and the stored completion', async () => {
      const id = await start();
      ctx.manager.cancel(id);
      setRunStatus(ctx.store, id, RUN_STATUS.review);
      expect(await run(['finish', id])).toBe(0);
      expect(last()).toEqual({ id, finished: true });
      expect(ctx.store.getRun(id)?.status).toBe(RUN_STATUS.done);
    });

    it('prints each changed file with its counts', async () => {
      const id = await start();
      const stat = { adds: 7, dels: 2, files: 1 };
      const file = { path: 'src/task.ts', status: 'modified', adds: 7, dels: 2 };
      const spy = respond(`/runs/${id}/changes`, { stat, files: [{ ...file, binary: false, patch: 'task patch' }] });
      try {
        expect(await run(['diff', id, '--stat'])).toBe(0);
        expect(last()).toEqual({ id, stat, files: [file] });
      } finally { spy.mockRestore(); }
    });

    it('opens the printed task URL once', async () => {
      const id = await start();
      const open = vi.fn();
      expect(await runTaskCommand(['open', id], {}, { ...io(), open })).toBe(0);
      const url = `${ctx.cockpit.origin}/p/default/tasks/${id}`;
      expect(open.mock.calls).toEqual([[url]]);
      expect(last()).toEqual({ id, url, opened: true });
    });

    it.each(['delivered', 'deferred'] as const)('prints the %s message delivery', async (delivery) => {
      const id = await start();
      const spy = respond(`/runs/${id}/messages`, { [delivery]: true });
      try {
        expect(await run(['send', id, 'message'])).toBe(0);
        expect(last()).toEqual({ id, delivery });
        expect(spy.mock.calls.map(([url]) => String(url))).toEqual([`${ctx.cockpit.api}/runs/${id}/messages`]);
      } finally { spy.mockRestore(); }
    });

    it.each([
      { status: 409, data: { error: 'another conflict' }, error: 'another conflict' },
      { status: 403, data: { error: 'session closed' }, error: 'session closed' },
      { status: 409, data: null, error: 'cockpit answered HTTP 409' },
    ])('does not resume a different refusal: $status $data', async ({ status, data, error }) => {
      const id = await start();
      const spy = respond(`/runs/${id}/messages`, data, status);
      try {
        expect(await run(['send', id, 'message', '--resume'])).toBe(2);
        expect(last()).toEqual({ code: 'refused', status, error });
        expect(spy.mock.calls.map(([url]) => String(url))).toEqual([`${ctx.cockpit.api}/runs/${id}/messages`]);
      } finally { spy.mockRestore(); }
    });

    it('passes a continuation refusal through', async () => {
      const id = await start();
      ctx.manager.cancel(id);
      const spy = respond(`/runs/${id}/continue`, { error: 'cannot continue' }, 409);
      try {
        expect(await run(['send', id, 'continue text', '--resume'])).toBe(2);
        expect(last()).toEqual({ code: 'refused', status: 409, error: 'cannot continue' });
      } finally { spy.mockRestore(); }
    });

    it('omits unselected start options and skips skill discovery', async () => {
      const spy = vi.spyOn(globalThis, 'fetch');
      try {
        expect(await run(['start', 'plain task'])).toBe(0);
        expect(spy.mock.calls.map(([url]) => String(url))).toEqual([`${ctx.cockpit.api}/runs`]);
        const body = JSON.parse(spy.mock.calls[0]![1]!.body as string) as Record<string, unknown>;
        expect(body).toEqual({ task: 'plain task', workflow: 'quick-task', clientRequestId: expect.any(String) });
        expect(last()).toEqual({
          id: expect.any(String), squawkCode: expect.stringMatching(/^\d{4}$/), url: expect.any(String), status: RUN_STATUS.queued,
          created: true, requestId: body.clientRequestId, options: [],
        });
      } finally { spy.mockRestore(); }
    });

    it('prints a branch returned by start', async () => {
      const id = await start();
      const record = ctx.store.getRun(id)!;
      const spy = respond('/runs', { ...record, branch: 'cez/example' }, 201);
      try {
        expect(await run(['start', 'branch task'])).toBe(0);
        expect(last()).toMatchObject({ id, branch: 'cez/example', created: true });
      } finally { spy.mockRestore(); }
    });

    it.each([
      { status: 200, catalog: {} },
      { status: 503, catalog: [] },
    ])('warns when the catalog is invalid or refused: $status', async ({ status, catalog }) => {
      const spy = respond('/runner-skills?runner=claude', catalog, status);
      try {
        expect(await run(['start', 'task', '--skill', 'wanted'])).toBe(0);
        expect(last()).toMatchObject({
          warning: 'could not check whether skill "wanted" is available; a missing id fails the step', created: true,
        });
        expect(ctx.store.getRun(last().id as string)?.task).toBe('task');
      } finally { spy.mockRestore(); }
    });

    it('checks the skill on the runner the server runs when the stored default is not registered', async () => {
      const spy = respond('/config', { defaultRunner: 'ghost' });
      try {
        expect(await run(['start', 'task', '--skill', 'wanted'])).toBe(0);
        const urls = spy.mock.calls.map(([url]) => String(url));
        expect(urls).toContain(`${ctx.cockpit.api}/runner-skills?runner=claude`);
        expect(urls.some((url) => url.includes('runner=ghost'))).toBe(false);
      } finally { spy.mockRestore(); }
    });

    it('does not mistake a different catalog entry for the requested skill', async () => {
      const spy = respond('/runner-skills?runner=codex', { runner: 'codex', source: 'live', skills: [{ id: 'other', name: 'Other' }], problems: [] });
      try {
        expect(await run(['start', 'task', '--skill', 'wanted', '--runner', 'codex'])).toBe(0);
        expect(last()).toMatchObject({ warning: 'skill "wanted" is not currently available; a missing id fails the step' });
        expect(spy.mock.calls.some(([url]) => String(url).endsWith('/runner-skills?runner=codex'))).toBe(true);
      } finally { spy.mockRestore(); }
    });

    it.each([[], ['--full']])('filters and sorts mixed statuses before limiting with %j', async (...flags) => {
      const a = await start('old done');
      const b = await start('queued');
      const c = await start('new done');
      setRunStatus(ctx.store, a, RUN_STATUS.done, { createdAt: '2026-01-01T00:00:00.000Z' });
      ctx.store.updateRun(b, { createdAt: '2026-01-03T00:00:00.000Z' });
      setRunStatus(ctx.store, c, RUN_STATUS.done, { createdAt: '2026-01-02T00:00:00.000Z' });
      const suffix = flags.length > 0 ? '/runs' : '/run-summaries?archived=recent';
      const response = await fetch(`${ctx.cockpit.api}${suffix}`);
      const rows = await response.json() as Array<{ createdAt: string }>;
      // The real server sorts too. Return oldest first to exercise the CLI's own order.
      const spy = respond(suffix, rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
      try {
        expect(await run(['list', ...flags, '--status', 'done', '--limit', '1'])).toBe(0);
        expect(last()).toMatchObject({ runs: [{ id: c }], total: 2 });
        expect(last().runs).toHaveLength(1);
      } finally { spy.mockRestore(); }
    });

    it.each([
      { status: 200, context: {} },
      { status: 503, context: { contextEvents: [], asOfSeq: 0 } },
    ])('omits a question when history is unavailable: $status', async ({ status, context }) => {
      const id = await start();
      ctx.store.commitWait(id, makeHumanWait({ id: randomUUID() }));
      setRunStatus(ctx.store, id, RUN_STATUS.waiting);
      ctx.store.eventLog.appendEvent(id, { type: 'ask.requested', requestId: 'ask-1', questions: [{ header: 'Choice', question: 'Which module?' }] });
      const response = await fetch(`${ctx.cockpit.api}/runs/${id}/history-context`);
      const data: unknown = status === 503 ? await response.json() : context;
      const spy = respond(`/runs/${id}/history-context`, data, status);
      try {
        expect(await run(['status', id])).toBe(0);
        expect(last()).toMatchObject({ id, status: RUN_STATUS.waiting });
        expect(last()).not.toHaveProperty('question');
      } finally { spy.mockRestore(); }
    });

    it('uses the default stdout for help', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        expect(await runTaskCommand(['-h'], {})).toBe(0);
        expect(log.mock.calls).toEqual([[taskHelp()]]);
      } finally { log.mockRestore(); }
    });

    it.each([new Error('discovery broke'), 'discovery broke'])('prints an unexpected discovery failure: %s', async (error) => {
      expect(await runTaskCommand(['list'], {}, { ...io(), discover: async () => { throw error; } })).toBe(2);
      expect(last()).toEqual({ code: 'internal', error: 'discovery broke' });
    });

    it.each(['  http://127.0.0.1:1234  ', '   '])('trims the environment URL: %j', async (url) => {
      const discover = vi.fn(async () => ctx.cockpit);
      const trimmed = url.trim() || undefined;
      expect(await runTaskCommand(['list'], { HSQ_URL: url }, { ...io(), discover })).toBe(0);
      expect(discover.mock.calls).toEqual([[{
        url: trimmed,
        ...(trimmed ? { urlSource: 'HSQ_URL' } : {}),
        repoDir: resolve(process.cwd()),
      }]]);
    });

    it('names --url vs HSQ_URL when an explicit override is unreachable outside a task session', async () => {
      const unreachable = (options: Parameters<typeof import('./discovery.ts').discoverCockpit>[0]) =>
        import('./discovery.ts').then(({ discoverCockpit }) => discoverCockpit({ ...options, timeoutMs: 200 }));

      expect(await runTaskCommand(['list', '--url', 'http://127.0.0.1:1'], {}, { ...io(), discover: unreachable })).toBe(2);
      expect(last()).toMatchObject({
        code: 'no-cockpit',
        error: 'no Squawk cockpit answered at http://127.0.0.1:1 (from --url)',
        hint: expect.stringContaining('check --url or omit it'),
      });

      expect(await runTaskCommand(['list'], { HSQ_URL: 'http://127.0.0.1:1' }, { ...io(), discover: unreachable })).toBe(2);
      expect(last()).toMatchObject({
        code: 'no-cockpit',
        error: 'no Squawk cockpit answered at http://127.0.0.1:1 (from HSQ_URL)',
        hint: expect.stringContaining('unset HSQ_URL'),
      });
    });

    it('ignores HSQ_COCKPIT_URL outside a task session and explains that in the no-cockpit hint when discovery fails', async () => {
      const discover = vi.fn(async () => ctx.cockpit);
      expect(await runTaskCommand(['list'], { HSQ_COCKPIT_URL: 'http://127.0.0.1:1', HSQ_PROJECT_ID: 'proj' }, { ...io(), discover })).toBe(0);
      expect(discover).toHaveBeenCalledWith({ url: undefined, repoDir: resolve(process.cwd()) });

      const failingDiscover = async () => {
        const { TaskCliError } = await import('./http.ts');
        throw new TaskCliError(2, { code: 'no-cockpit', error: 'no running cockpit serves /repo', hint: 'start the cockpit in /repo with: hsq' });
      };
      expect(await runTaskCommand(['list'], { HSQ_COCKPIT_URL: 'http://127.0.0.1:1' }, { ...io(), discover: failingDiscover })).toBe(2);
      expect(last()).toMatchObject({
        code: 'no-cockpit',
        error: 'no running cockpit serves /repo',
        hint: 'start the cockpit in /repo with: hsq; HSQ_COCKPIT_URL is ignored outside a task session; pass --url or set HSQ_URL to target a specific cockpit',
      });

      const silentDiscover = async () => {
        const { TaskCliError } = await import('./http.ts');
        throw new TaskCliError(2, { code: 'unavailable', error: 'http://127.0.0.1:4321 did not answer within 5 s' });
      };
      expect(await runTaskCommand(['list'], { HSQ_COCKPIT_URL: 'http://127.0.0.1:1' }, { ...io(), discover: silentDiscover })).toBe(2);
      expect(last()).toEqual({
        code: 'unavailable',
        error: 'http://127.0.0.1:4321 did not answer within 5 s',
        hint: 'HSQ_COCKPIT_URL is ignored outside a task session; pass --url or set HSQ_URL to target a specific cockpit',
      });
    });

    // E6 S2 (hearsay-tools/squawk#4806): inside a task, status also binds strictly to the session
    // credential and fails closed without one instead of escaping to operator discovery.
    it('fails closed on status inside a task when session credentials are absent', async () => {
      const id = await start();
      const before = ctx.discoveries;
      expect(await runTaskCommand(['status', id], { HSQ_TASK_ID: 'agent' }, io())).toBe(2);
      expect(last()).toMatchObject({ code: 'unauthenticated' });
      expect(ctx.discoveries).toBe(before);
    });
  });

  describe('command text input (hearsay-tools/cezarion#2353)', () => {
    /** Restore the real stream even when a CLI assertion fails. */
    const withStdin = async (chunks: unknown[], action: () => Promise<void>) => {
      const descriptor = Object.getOwnPropertyDescriptor(process, 'stdin')!;
      Object.defineProperty(process, 'stdin', { configurable: true, value: Readable.from(chunks) });
      try { await action(); } finally { Object.defineProperty(process, 'stdin', descriptor); }
    };

    it('reads native stdin buffers and string chunks without changing text', async () => {
      const options = io();
      delete options.stdin;
      await withStdin([Buffer.from('first é\n'), 'second ', 42], async () => {
        expect(await runTaskCommand(['start', '--task-file', '-'], {}, options)).toBe(0);
        expect(ctx.store.getRun(last().id as string)?.task).toBe('first é\nsecond 42');
      });
    });

    it.each([
      { size: 400_000, error: 'task is longer than 100000 characters' },
      { size: 400_001, error: 'stdin is larger than the 100000-character limit' },
    ])('bounds native stdin at $size bytes', async ({ size, error }) => {
      const options = io();
      delete options.stdin;
      await withStdin([Buffer.alloc(size, 'x')], async () => {
        expect(await runTaskCommand(['start', '--task-file', '-'], {}, options)).toBe(64);
        expect(last()).toMatchObject({ code: 'invalid_input', error });
        expect(ctx.discoveries).toBe(0);
      });
    });

    // /proc exposes open file paths on Linux only; CI runs this resource check there.
    it.skipIf(process.platform !== 'linux')('reads the complete UTF-8 file and closes its descriptor', async () => {
      const path = join(ctx.harness.repoRoot, 'task.txt');
      const task = 'é'.repeat(100_000);
      writeFileSync(path, task);
      expect(await run(['start', '--task-file', path])).toBe(0);
      expect(ctx.store.getRun(last().id as string)?.task).toBe(task);
      // A leaked descriptor is an OS-visible resource, even after the read succeeds.
      const paths = readdirSync('/proc/self/fd').map((fd) => {
        try { return readlinkSync(`/proc/self/fd/${fd}`); } catch { return undefined; }
      });
      expect(paths).not.toContain(path);
    });

    it.each([
      { size: 400_000, error: 'task is longer than 100000 characters' },
      { size: 400_001, error: 'byte limit' },
    ])('bounds a text file at $size bytes', async ({ size, error }) => {
      const path = join(ctx.harness.repoRoot, 'task.txt');
      writeFileSync(path, Buffer.alloc(size, 'x'));
      expect(await run(['start', '--task-file', path])).toBe(64);
      expect(last()).toMatchObject({ code: 'invalid_input', error: error === 'byte limit' ? `${path} is larger than the 100000-character limit` : error });
      expect(ctx.discoveries).toBe(0);
    });

    it('refuses a missing text file before discovery', async () => {
      const path = join(ctx.harness.repoRoot, 'absent.txt');
      expect(await run(['start', '--task-file', path])).toBe(64);
      expect(last()).toMatchObject({ code: 'invalid_input', error: `cannot read ${path}` });
      expect(ctx.discoveries).toBe(0);
    });

    it.each([
      { argv: ['start'], error: 'start is missing the task' },
      { argv: ['send', 'id', '  '], error: 'send is missing the text' },
      { argv: ['start', 'text', '--task-file', '-'], error: 'start takes the task as an argument or a file, not both' },
      { argv: ['send', 'id', 'text', '--text-file', '-'], error: 'send takes the text as an argument or a file, not both' },
    ])('prints the complete text refusal for $argv', async ({ argv, error }) => {
      expect(await run(argv)).toBe(64);
      expect(last()).toMatchObject({ code: 'invalid_input', error });
      expect(ctx.discoveries).toBe(0);
    });
  });
});
