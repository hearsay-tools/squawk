import '../built-in-run-slots.testkit.ts';
import '../features/webhooks/capability.testkit.ts';
import '../core/register-all-runners.testkit.ts';
import { BUILT_IN_RUNNER_IDS } from '../core/built-in-runner-ids.testkit.ts';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { taskResultSchema, type TaskResult } from '@open-mercato/cezar-contract/task-result';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { describe, expect, it, vi } from 'vitest';
import { parentReadiness } from '../workflows/run/supervisor-readiness.ts';
import { createWorktree } from '../git-worktree.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { captureTaskResultBeforeRemoval, markTaskResultWorktreeDeleted } from '../runs/task-result-preparation.ts';
import { artifactDirectory, publishArtifact } from '../task-files/artifact-kind.ts';
import { runTaskCommand, taskHelp, type TaskIo } from './cli.ts';
import { discoverCockpit } from './discovery.ts';
import { TaskCliError } from './http.ts';
import { taskCliFixture } from './cli.testkit.ts';

describe('cez task', () => {
  const ctx = taskCliFixture();
  const { io, run, last, start, withWebhook } = ctx;

  describe('start', () => {
    it('creates a queued run in the cockpit and prints its thread url', async () => {
      expect(await run(['start', 'do the thing'])).toBe(0);
      const printed = last();
      expect(printed).toMatchObject({ status: RUN_STATUS.queued, created: true });
      expect(printed.url).toBe(`${ctx.cockpit.origin}/p/default/tasks/${printed.id as string}`);
      expect(ctx.store.getRun(printed.id as string)?.task).toBe('do the thing');
      expect(ctx.store.getRun(printed.id as string)?.archiveWhenDone).not.toBe(true);
      expect(ctx.store.getRun(printed.id as string)?.autoMergePr).not.toBe(true);
    });

    it.each([
      ['--archive-when-done', { archiveWhenDone: true }],
      ['--auto-merge-pr', { autoMergePr: true }],
    ] as const)('saves %s without enabling the other completion control', async (flag, expected) => {
      expect(await run(['start', 'complete this task', flag])).toBe(0);
      const record = ctx.store.getRun(last().id as string)!;
      expect(record).toMatchObject(expected);
      expect(record[flag === '--archive-when-done' ? 'autoMergePr' : 'archiveWhenDone']).not.toBe(true);
    });

    // hearsay-tools/cezarion#2784: both task access switches default on; each --no-* flag turns one off.
    it.each([
      [[], { allowWorkers: true, allowMessaging: true }],
      [['--no-workers'], { allowWorkers: false, allowMessaging: true }],
      [['--no-messaging'], { allowWorkers: true, allowMessaging: false }],
      [['--no-workers', '--no-messaging'], { allowWorkers: false, allowMessaging: false }],
    ] as const)('saves task access from %j', async (flags, expected) => {
      expect(await run(['start', 'access this task', ...flags])).toBe(0);
      expect(ctx.store.getRun(last().id as string)).toMatchObject(expected);
    });

    it.each(['positional', 'file', 'stdin', 'workflow', 'skill'] as const)('preserves %s task input with both completion controls', async (source) => {
      const text = 'multi\nline "quoted" `code` $HOME';
      const taskPath = join(ctx.harness.repoRoot, 'task.md');
      writeFileSync(taskPath, text);
      const input = source === 'file' ? ['--task-file', taskPath]
        : source === 'stdin' ? ['--task-file', '-'] : [text];
      const execution = source === 'workflow' ? ['--workflow', 'quick-task']
        : source === 'skill' ? ['--skill', 'completion-skill'] : [];
      expect(await run(['start', ...input, ...execution, '--archive-when-done', '--auto-merge-pr'], text)).toBe(0);
      const record = ctx.store.getRun(last().id as string)!;
      expect(record).toMatchObject({ task: text, archiveWhenDone: true, autoMergePr: true });
      if (source === 'skill') expect(record.workflowDef?.steps).toEqual([
        { id: 'task', name: 'completion-skill', skill: 'completion-skill', prompt: '{{task}}' },
      ]);
      else expect(record.workflow).toBe('quick-task');
    });

    it('retries starts with completion controls and rejects changed controls', async () => {
      const id = randomUUID();
      const args = ['start', 'x', '--request-id', id, '--archive-when-done', '--auto-merge-pr'];
      expect(await run(args)).toBe(0);
      const first = last();
      expect(await run(args)).toBe(0);
      expect(last()).toMatchObject({ id: first.id, created: false });
      for (const flag of ['--archive-when-done', '--auto-merge-pr']) {
        expect(await run(args.filter((arg) => arg !== flag))).toBe(2);
        expect(last()).toMatchObject({ error: 'request id payload conflict' });
      }
      expect(ctx.store.queries.listRuns()).toHaveLength(1);
      expect(ctx.store.getRun(first.id as string)).toMatchObject({ archiveWhenDone: true, autoMergePr: true });
    });

    it('starts a run with the selected runner-listed skill as its agent step', async () => {
      const originalFetch = globalThis.fetch;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
        String(url) === `${ctx.cockpit.api}/runner-skills?runner=claude`
          ? Promise.resolve(Response.json({ runner: 'claude', source: 'live', problems: [],
            skills: [{ id: 'cli-sample-skill', name: 'CLI sample skill', scope: 'repo' }] }))
          : originalFetch(url, init));
      try {
        expect(await run(['start', 'do the thing', '--skill', 'cli-sample-skill'])).toBe(0);
        expect(fetchSpy.mock.calls.map(([url]) => String(url))).toEqual([`${ctx.cockpit.api}/config`, `${ctx.cockpit.origin}/api/v1/runners`, `${ctx.cockpit.api}/runner-skills?runner=claude`, `${ctx.cockpit.api}/runs`]);
        expect(last()).not.toHaveProperty('warning');
      } finally { fetchSpy.mockRestore(); }
      const record = ctx.store.getRun(last().id as string);
      expect(record?.workflowDef?.steps).toEqual([
        { id: 'task', name: 'cli-sample-skill', skill: 'cli-sample-skill', prompt: '{{task}}' },
      ]);
      expect(record?.task).toBe('do the thing');
    });


    it('retries an accepted skill start after the skill disappears', async () => {
      const dir = join(ctx.harness.repoRoot, '.ai/skills');
      mkdirSync(dir, { recursive: true });
      const path = join(dir, 'cli-sample-skill.md');
      writeFileSync(path, '# CLI sample skill\n');
      const args = ['start', 'x', '--skill', 'cli-sample-skill', '--request-id', '2b7e1c9a-5d4f-4a3b-8c2d-1e0f9a8b7c6d'];
      expect(await run(args)).toBe(0);
      const first = last();
      unlinkSync(path);
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      try {
        expect(await run(args)).toBe(0);
        expect(fetchSpy.mock.calls.map(([url]) => String(url))).toEqual([`${ctx.cockpit.api}/config`, `${ctx.cockpit.origin}/api/v1/runners`, `${ctx.cockpit.api}/runner-skills?runner=claude`, `${ctx.cockpit.api}/runs`]);
      } finally { fetchSpy.mockRestore(); }
      expect(last()).toMatchObject({
        id: first.id, created: false,
        warning: 'skill "cli-sample-skill" is not currently available; a missing id fails the step',
      });
      expect(ctx.store.queries.listRuns()).toHaveLength(1);
    });

    it('warns on an unknown skill, starts the run, and never downloads run history', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      try {
        expect(await run(['start', 'x', '--skill', 'not-a-real-cli-skill', '--request-id', '2b7e1c9a-5d4f-4a3b-8c2d-1e0f9a8b7c6d'])).toBe(0);
        expect(fetchSpy.mock.calls.map(([url]) => String(url))).toEqual([`${ctx.cockpit.api}/config`, `${ctx.cockpit.origin}/api/v1/runners`, `${ctx.cockpit.api}/runner-skills?runner=claude`, `${ctx.cockpit.api}/runs`]);
      } finally { fetchSpy.mockRestore(); }
      expect(last()).toMatchObject({
        created: true,
        warning: 'skill "not-a-real-cli-skill" is not currently available; a missing id fails the step',
      });
      expect(ctx.store.getRun(last().id as string)?.workflowDef?.steps).toEqual([
        { id: 'task', name: 'not-a-real-cli-skill', skill: 'not-a-real-cli-skill', prompt: '{{task}}' },
      ]);
      expect(ctx.store.queries.listRuns()).toHaveLength(1);
    });

    it('warns and still starts when the skill catalog is unavailable', async () => {
      const originalFetch = globalThis.fetch;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
        String(url) === `${ctx.cockpit.api}/runner-skills?runner=claude`
          ? Promise.resolve(new Response(JSON.stringify({ error: 'catalog unavailable' }), { status: 503, headers: { 'content-type': 'application/json' } }))
          : originalFetch(url, init));
      try {
        expect(await run(['start', 'x', '--skill', 'maybe-there'])).toBe(0);
        expect(fetchSpy.mock.calls.map(([url]) => String(url))).toEqual([`${ctx.cockpit.api}/config`, `${ctx.cockpit.origin}/api/v1/runners`, `${ctx.cockpit.api}/runner-skills?runner=claude`, `${ctx.cockpit.api}/runs`]);
      } finally { fetchSpy.mockRestore(); }
      expect(last()).toMatchObject({
        created: true,
        warning: 'could not check whether skill "maybe-there" is available; a missing id fails the step',
      });
      expect(ctx.store.queries.listRuns()).toHaveLength(1);
    });

    it('warns and still starts when the catalog request fails', async () => {
      const originalFetch = globalThis.fetch;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
        String(url) === `${ctx.cockpit.api}/runner-skills?runner=claude`
          ? Promise.reject(new TypeError('catalog offline'))
          : originalFetch(url, init));
      try {
        expect(await run(['start', 'x', '--skill', 'maybe-there'])).toBe(0);
        expect(fetchSpy.mock.calls.map(([url]) => String(url))).toEqual([`${ctx.cockpit.api}/config`, `${ctx.cockpit.origin}/api/v1/runners`, `${ctx.cockpit.api}/runner-skills?runner=claude`, `${ctx.cockpit.api}/runs`]);
      } finally { fetchSpy.mockRestore(); }
      expect(last()).toMatchObject({
        created: true,
        warning: 'could not check whether skill "maybe-there" is available; a missing id fails the step',
      });
      expect(ctx.store.queries.listRuns()).toHaveLength(1);
    });

    it('rejects a changed retry payload even after its skill disappears', async () => {
      const dir = join(ctx.harness.repoRoot, '.ai/skills');
      mkdirSync(dir, { recursive: true });
      const path = join(dir, 'cli-sample-skill.md');
      writeFileSync(path, '# CLI sample skill\n');
      const id = '2b7e1c9a-5d4f-4a3b-8c2d-1e0f9a8b7c6d';
      expect(await run(['start', 'x', '--skill', 'cli-sample-skill', '--request-id', id])).toBe(0);
      unlinkSync(path);
      expect(await run(['start', 'different task', '--skill', 'cli-sample-skill', '--request-id', id])).toBe(2);
      expect(last()).toMatchObject({ error: 'request id payload conflict' });
      expect(ctx.store.queries.listRuns()).toHaveLength(1);
    });



    it('reports created:false for a retry with the same request id', async () => {
      const id = '2b7e1c9a-5d4f-4a3b-8c2d-1e0f9a8b7c6d';
      expect(await run(['start', '--request-id', id, 'x'])).toBe(0);
      const first = last();
      expect(await run(['start', '--request-id', id, 'x'])).toBe(0);
      expect(last()).toMatchObject({ id: first.id, created: false });
      expect(ctx.store.queries.listRuns()).toHaveLength(1);
    });

    it('passes a request-id payload conflict through with exit 2 and starts nothing', async () => {
      const id = '2b7e1c9a-5d4f-4a3b-8c2d-1e0f9a8b7c6d';
      await run(['start', '--request-id', id, 'x']);
      expect(await run(['start', '--request-id', id, 'y'])).toBe(2);
      expect(last()).toMatchObject({ error: 'request id payload conflict' });
      expect(ctx.store.queries.listRuns()).toHaveLength(1);
    });

    it('reads the task from stdin with --task-file -', async () => {
      const text = 'multi\nline "quoted" `code` $HOME';
      expect(await run(['start', '--task-file', '-'], text)).toBe(0);
      expect(ctx.store.getRun(last().id as string)?.task).toBe(text);
    });

    it('treats empty stdin as a usage error and starts nothing', async () => {
      expect(await run(['start', '--task-file', '-'], '  \n')).toBe(64);
      expect(last()).toMatchObject({ code: 'invalid_input' });
      expect(ctx.store.queries.listRuns()).toHaveLength(0);
    });

    it('rejects empty stdin as a usage error even when no cockpit is running', async () => {
      const noCockpit = async () => { throw new TaskCliError(2, { code: 'no-cockpit', error: 'none' }); };
      expect(await runTaskCommand(['start', '--task-file', '-'], {}, { ...io('  '), discover: noCockpit })).toBe(64);
      expect(last()).toMatchObject({ code: 'invalid_input' });
      expect(await runTaskCommand(['send', 'r1', '--text-file', '-'], {}, { ...io(''), discover: noCockpit })).toBe(64);
      expect(last()).toMatchObject({ code: 'invalid_input' });
    });

    it('does not opt in on a project without a webhook, and prints notify:false (#589)', async () => {
      const id = await start();
      expect(last().notify).toBe(false);
      expect(ctx.store.getRun(id)?.notify).toBeUndefined();
    });

    it('refuses an explicit --notify on a project without a webhook with the hint, exit 2', async () => {
      expect(await run(['start', 'do it', '--notify'])).toBe(2);
      expect(String(last().error)).toContain('no task webhook');
    });

    it('does not opt in by default on a project with a webhook; only --notify opts in', async () => {
      await withWebhook();
      // Real discovery reads the registry, which lists this project's webhook.
      const discovered: TaskIo = { ...io(), discover: () => discoverCockpit({ url: ctx.cockpit.origin, repoDir: ctx.harness.repoRoot }) };
      const startWith = (flags: string[]) => runTaskCommand(['start', 'do it', ...flags], {}, discovered);
      expect(await startWith([])).toBe(0);
      expect(last().notify).toBe(false);
      expect(ctx.store.getRun(last().id as string)?.notify).toBeUndefined();
      expect(await startWith(['--notify'])).toBe(0);
      expect(last().notify).toBe(true);
      expect(ctx.store.getRun(last().id as string)?.notify).toBe(true);
      expect(await startWith(['--no-notify'])).toBe(0);
      expect(last().notify).toBe(false);
      expect(ctx.store.getRun(last().id as string)?.notify).toBeUndefined();
    });


    describe('runner flag (hearsay-tools/cezarion#632)', () => {
      const cases = BUILT_IN_RUNNER_IDS.flatMap((runner) => [
        { runner, flags: ['--runner', runner] },
        { runner, flags: ['--backend', runner] },
        { runner, flags: ['--runner', runner, '--backend', runner] },
      ]);
      it.each(cases)('$flags sends runner $runner on the run API', async ({ runner, flags }) => {
        expect(await run(['start', ...flags, 'x'])).toBe(0);
        expect(ctx.store.getRun(last().id as string)?.runner).toBe(runner);
      });


      it('shows --runner first and --backend as a one-line alias in start help', () => {
        const lines = taskHelp('start').split('\n');
        const runnerLine = lines.findIndex((line) => line.startsWith('  --runner '));
        const backendLines = lines.flatMap((line, index) => (line.includes('--backend') ? [index] : []));
        expect(runnerLine).toBeGreaterThan(-1);
        expect(backendLines).toEqual([runnerLine + 1]);
        expect(lines[runnerLine + 1]).toMatch(/^ {2}--backend .*Alias of --runner\.$/);
      });
    });

    it('forwards --no-worktree and --autonomous', async () => {
      expect(await run(['start', '--no-worktree', '--autonomous', 'x'])).toBe(0);
      const record = ctx.store.getRun(last().id as string);
      expect(record?.worktree).toBe(false);
      expect(record?.autonomous).toBe(true);
    });
  });

  describe('result (E2 S3)', () => {
    function initGitRepo(repoRoot: string): void {
      execFileSync('git', ['init', '-q', '-b', 'main', repoRoot]);
      writeFileSync(join(repoRoot, 'base.txt'), 'base\n');
      execFileSync('git', ['-C', repoRoot, 'add', 'base.txt']);
      execFileSync('git', ['-C', repoRoot, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
    }

    function assertNoHostPaths(result: TaskResult): void {
      expect(result.workspace).not.toHaveProperty('path');
      expect(result.diff).not.toHaveProperty('path');
      if (result.artifacts.state === 'available') {
        for (const item of result.artifacts.items) expect(item).not.toHaveProperty('path');
      }
    }

    it('prints a live task result with diff omitted by default, bounded with --diff --max-chars, and zero host paths', async () => {
      initGitRepo(ctx.harness.repoRoot);
      const rec = ctx.store.createRun({ title: 'cli live', workflow: 'quick-task', task: 'edit', steps: [] });
      const wt = await createWorktree(ctx.harness.repoRoot, rec.id, 'main');
      writeFileSync(join(wt.path, 'change.txt'), 'added line\n'.repeat(20));
      execFileSync('git', ['-C', wt.path, 'add', 'change.txt']);
      execFileSync('git', ['-C', wt.path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'work']);
      const dataDir = join(ctx.harness.repoRoot, '.ai/cezar');
      const reportPath = join(ctx.harness.repoRoot, 'notes.txt');
      writeFileSync(reportPath, 'published artifact\n');
      await publishArtifact(artifactDirectory(dataDir, rec.id), rec.id, reportPath);
      ctx.store.eventLog.appendEvent(rec.id, { type: 'text', text: 'CLI result summary.' });
      setRunStatus(ctx.store, rec.id, RUN_STATUS.done, {
        worktreePath: wt.path,
        branch: wt.branch,
        baseBranch: 'main',
      });

      expect(await run(['result', rec.id])).toBe(0);
      const defaultOut = taskResultSchema.parse(last());
      expect(defaultOut).toMatchObject({
        taskId: rec.id,
        source: 'live',
        status: RUN_STATUS.done,
        settled: true,
        summary: { state: 'available', text: 'CLI result summary.' },
        diff: { state: 'available', truncated: false },
      });
      expect(defaultOut.diff.state === 'available' ? defaultOut.diff.patch : undefined).toBeUndefined();
      assertNoHostPaths(defaultOut);

      expect(await run(['result', rec.id, '--diff'])).toBe(0);
      const withDiff = taskResultSchema.parse(last());
      expect(withDiff.diff).toMatchObject({
        state: 'available',
        patch: expect.stringContaining('+added line'),
        patchTruncated: false,
      });
      assertNoHostPaths(withDiff);

      expect(await run(['result', rec.id, '--diff', '--max-chars', '35'])).toBe(0);
      const capped = taskResultSchema.parse(last());
      expect(capped.diff).toMatchObject({ state: 'available', patchTruncated: true });
      expect(capped.diff.state === 'available' ? capped.diff.patch?.length : 0).toBe(35);
      assertNoHostPaths(capped);
    });

    it('reads a stored task result after worktree removal', async () => {
      initGitRepo(ctx.harness.repoRoot);
      const rec = ctx.store.createRun({ title: 'cli stored', workflow: 'quick-task', task: 'edit', steps: [] });
      const wt = await createWorktree(ctx.harness.repoRoot, rec.id, 'main');
      writeFileSync(join(wt.path, 'saved.txt'), 'stored patch line\n');
      execFileSync('git', ['-C', wt.path, 'add', 'saved.txt']);
      execFileSync('git', ['-C', wt.path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'saved']);
      setRunStatus(ctx.store, rec.id, RUN_STATUS.done, {
        worktreePath: wt.path,
        branch: wt.branch,
        baseBranch: 'main',
      });
      await captureTaskResultBeforeRemoval(ctx.harness.repoRoot, ctx.store, ctx.store.getRun(rec.id)!);
      rmSync(wt.path, { recursive: true, force: true });
      ctx.store.updateRun(rec.id, { worktreePath: undefined, branch: undefined });
      markTaskResultWorktreeDeleted(ctx.store, ctx.store.getRun(rec.id)!);

      expect(await run(['result', rec.id, '--diff'])).toBe(0);
      const stored = taskResultSchema.parse(last());
      expect(stored).toMatchObject({
        taskId: rec.id,
        source: 'stored',
        workspace: { kind: 'owned', state: 'deleted' },
        diff: { state: 'available', patch: expect.stringContaining('+stored patch line') },
      });
      assertNoHostPaths(stored);
    });

    it('rejects --max-chars without --diff, invalid --max-chars, and invalid ids with exit 64 before discovery', async () => {
      expect(await run(['result', 'run-1', '--max-chars', '100'])).toBe(64);
      expect(last()).toMatchObject({ code: 'invalid_input', error: '--max-chars needs --diff' });

      for (const badMax of ['0', '-1', '200001', 'abc', '1.5', '']) {
        expect(await run(['result', 'run-1', '--diff', `--max-chars=${badMax}`]), badMax).toBe(64);
        expect(last()).toMatchObject({ code: 'invalid_input', error: '--max-chars must be an integer from 1 to 200000' });
      }

      for (const badId of ['a..b', '.hidden', 'bad id']) {
        expect(await run(['result', badId]), badId).toBe(64);
        expect(last()).toMatchObject({ code: 'invalid_input', error: expect.stringContaining('invalid task id') });
      }

      expect(await run(['result', '--help'])).toBe(0);
      expect(ctx.out.at(-1)).toContain('--diff');
      expect(ctx.out.at(-1)).toContain('--max-chars');
      expect(ctx.discoveries).toBe(0);
    });

    it('returns exit 2 with { code: refused, status, error } on 404, 409, and Host 403', async () => {
      expect(await run(['result', randomUUID()])).toBe(2);
      expect(last()).toEqual({ code: 'refused', status: 404, error: 'not found' });

      const originalFetch = globalThis.fetch;
      const conflictSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
        String(url).endsWith('/runs/corrupt-run/result')
          ? Promise.resolve(Response.json({ error: 'this run could not be read' }, { status: 409 }))
          : originalFetch(url, init));
      try {
        expect(await run(['result', 'corrupt-run'])).toBe(2);
        expect(last()).toEqual({ code: 'refused', status: 409, error: 'this run could not be read' });
      } finally { conflictSpy.mockRestore(); }

      const forbiddenSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
        String(url).endsWith('/runs/forbidden-run/result')
          ? Promise.resolve(Response.json({ error: 'forbidden: unexpected Host header' }, { status: 403 }))
          : originalFetch(url, init));
      try {
        expect(await run(['result', 'forbidden-run'])).toBe(2);
        expect(last()).toEqual({ code: 'refused', status: 403, error: 'forbidden: unexpected Host header' });
      } finally { forbiddenSpy.mockRestore(); }
    });

    it('reading a settled worker via hsq task result does not clear the supervisor done gate', async () => {
      const parentId = await start('parent');
      const childId = ctx.worker(parentId);
      const gen = ctx.store.workerExecutions.commitWorkerExecutionStart(childId);
      ctx.store.workerExecutions.commitWorkerExecutionComplete(childId, gen);
      setRunStatus(ctx.store, childId, RUN_STATUS.done);

      expect(await run(['result', childId])).toBe(0);
      expect(taskResultSchema.parse(last())).toMatchObject({ taskId: childId, parentRunId: parentId, settled: true });

      const freshParent = ctx.store.getRun(parentId)!;
      const freshWorker = ctx.store.getRun(childId)!;
      expect(freshParent.workerAcknowledgements).toBeUndefined();
      expect(parentReadiness(freshParent, freshParent, [{
        workerId: childId,
        run: freshWorker,
        terminated: true,
        result: ctx.store.workerResults.readWorkerResult(parentId, childId),
        legacyResult: ctx.store.taskResults.readLegacyWorkerResult(parentId, childId),
      }])).toEqual([{ workerId: childId, reason: 'uncollected' }]);
    });
  });
});
