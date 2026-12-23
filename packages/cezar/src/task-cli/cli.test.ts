// real-clock: exercises real loopback HTTP fetch, git worktrees, and holdTaskWait timers
import '../features/workers/task-spawn.testkit.ts';
import '../built-in-run-slots.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import '../features/webhooks/capability.testkit.ts';
import '../core/register-all-runners.testkit.ts';
import { BUILT_IN_RUNNER_IDS } from '../core/built-in-runner-ids.testkit.ts';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownedWorkspace } from '@open-mercato/cezar-contract/delegation';
import { taskRemoveResultSchema } from '@open-mercato/cezar-contract/run-requests';
import { taskResultSchema, taskSummaryPageSchema, type TaskResult } from '@open-mercato/cezar-contract/task-result';
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makeHumanWait, WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRunner } from '../core/runner-registry.ts';
import { CoreSessionController } from '../core/session-controller.ts';
import { workspaceKinds } from '../features/workers/workspace-kinds.ts';
import { createWorktree } from '../git-worktree.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { projectPaths } from '../project-paths.ts';
import { openTestRunStore } from '../runs/run-store-open.testkit.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { captureTaskResultBeforeRemoval, markTaskResultWorktreeDeleted } from '../runs/task-result-preparation.ts';
import { createRunManager } from '../server/engine-run-manager.testkit.ts';
import { fakeRunManager } from '../server/fake-run-manager.testkit.ts';
import { createSessionRunsRouter } from '../server/session-runs-mount.ts';
import { artifactDirectory, publishArtifact } from '../task-files/artifact-kind.ts';
import { parentReadiness } from '../workflows/run/supervisor-readiness.ts';
import { taskCleanups } from '../workspaces/task-cleanup.ts';
import { runTaskCommand, taskHelp, type TaskIo } from './cli.ts';
import { discoverCockpit } from './discovery.ts';
import { cockpitForSession, TaskCliError } from './http.ts';
import { getTaskResult, getTaskSummary } from './operations.ts';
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

    it.each([['none', 'none'], ['250', 250]] as const)('saves --wake-limit %s', async (flag, expected) => {
      expect(await run(['start', 'poll', '--wake-limit', flag])).toBe(0);
      expect(ctx.store.getRun(last().id as string)).toMatchObject({ wakeLimit: expected });
    });

    it.each(['0', '10001', 'forever', '1.5'])('refuses --wake-limit %s', async (flag) => {
      expect(await run(['start', 'poll', '--wake-limit', flag])).toBe(64);
      expect(last()).toMatchObject({ error: '--wake-limit must be none or an integer between 1 and 10000' });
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
      expect(ctx.store.getRun(id)?.pluginOptions?.webhooks).toBeUndefined();
    });

    it('refuses an explicit --notify on a project without a webhook with the hint, exit 2', async () => {
      expect(await run(['start', 'do it', '--notify'])).toBe(2);
      expect(String(last().error)).toContain('no task webhook');
    });

    it('replays a start after notification changes but conflicts on a changed option', async () => {
      await withWebhook();
      const args = ['start', 'do it', '--request-id', '2b7e1c9a-5d4f-4a3b-8c2d-1e0f9a8b7c6d'];
      expect(await run([...args, '--notify'])).toBe(0);
      const id = last().id as string;
      ctx.store.updateRun(id, { pluginOptions: { webhooks: false } });
      expect(await run([...args, '--notify'])).toBe(0);
      expect(last()).toMatchObject({ id, created: false, notify: false });
      expect(await run([...args, '--no-notify'])).toBe(2);
      expect(last()).toMatchObject({ error: 'request id payload conflict' });
      expect(ctx.store.queries.listRuns()).toHaveLength(1);
    });

    it('does not opt in by default on a project with a webhook; only --notify opts in', async () => {
      await withWebhook();
      // Real discovery reads the registry, which lists this project's webhook.
      const discovered: TaskIo = { ...io(), discover: () => discoverCockpit({ url: ctx.cockpit.origin, repoDir: ctx.harness.repoRoot }) };
      const startWith = (flags: string[]) => runTaskCommand(['start', 'do it', ...flags], {}, discovered);
      expect(await startWith([])).toBe(0);
      expect(last().notify).toBe(false);
      expect(ctx.store.getRun(last().id as string)?.pluginOptions?.webhooks).toBeUndefined();
      expect(await startWith(['--notify'])).toBe(0);
      expect(last().notify).toBe(true);
      expect(ctx.store.getRun(last().id as string)?.pluginOptions?.webhooks).toBe(true);
      expect(await startWith(['--no-notify'])).toBe(0);
      expect(last().notify).toBe(false);
      expect(ctx.store.getRun(last().id as string)?.pluginOptions?.webhooks).toBeUndefined();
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
      const dataDir = join(ctx.harness.repoRoot, '.ai/squawk');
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
      const gen = ctx.store.taskExecutions.commitTaskExecutionStart(childId, { subject: 'worker' });
      ctx.store.taskExecutions.commitTaskExecutionComplete(childId, gen);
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
        result: ctx.store.taskResults.read(childId, { parentId })?.result,
        legacyResult: ctx.store.taskResults.read(childId, { scope: 'legacy', parentId })?.result,
      }])).toEqual([{ workerId: childId, reason: 'uncollected' }]);
    });
  });

  describe('E6 S2: remove, --ask-seq, and inside-task session binding (hearsay-tools/squawk#4806)', () => {
    const cleanups: Array<() => Promise<void>> = [];
    afterEach(async () => {
      while (cleanups.length > 0) await cleanups.pop()!();
    });

    function initGitRepo(repoRoot: string): void {
      execFileSync('git', ['init', '-q', '-b', 'main', repoRoot]);
      writeFileSync(join(repoRoot, '.gitignore'), '.ai/\n');
      writeFileSync(join(repoRoot, 'base.txt'), 'base\n');
      execFileSync('git', ['-C', repoRoot, 'add', '.gitignore', 'base.txt']);
      execFileSync('git', ['-C', repoRoot, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
    }

    async function startSessionFixture(options: { realManager?: boolean } = {}) {
      const root = mkdtempSync(join(tmpdir(), 'hsq-task-s2-'));
      initGitRepo(root);
      const home = testHome();
      const dataDir = projectPaths(root).write;
      const store = openTestRunStore(dataDir, { keepLive: true });
      const manager = options.realManager
        ? createRunManager(store, root, { createRunner, home })
        : fakeRunManager(store, root, home);
      if (!options.realManager) {
        vi.spyOn(manager as ReturnType<typeof fakeRunManager>, 'delegationExecutionSettings').mockReturnValue({
          cwd: root,
          runner: 'claude',
          model: 'opus',
          effort: 'high',
          agentProfile: 'default',
          accountBinding: { provider: 'claude', profileId: 'default', homePath: root, claudeLayout: { kind: 'relocated' } },
        });
      }
      const parent = store.createRun({
        title: 'parent',
        task: 'parent task',
        workflow: 'quick-task',
        runner: 'claude',
        model: 'opus',
        effort: 'high',
        steps: [],
      });
      setRunStatus(store, parent.id, RUN_STATUS.running, {
        worktreePath: root,
        delegation: {
          role: 'root',
          permissions: ['spawn', 'inspect', 'steer', 'stop', 'destroy', 'diff', 'wait'],
          receipts: [],
        },
      });
      const controller = await CoreSessionController.start({
        cleanup: taskCleanups(),
        buildTaskRoutes: createSessionRunsRouter({
          home,
          modelCatalog: { get: async () => ({ runner: 'claude', models: [], source: 'unavailable' as const, stale: true }) },
          providerStatus: async () => ({ providers: [] }),
          workerCleanup: taskCleanups(),
          conversationsAvailable: true,
        }),
      });
      controller.attachProject({ home, id: 'project', root, dataDir, store, manager });
      const token = controller.credentials.issue('project', parent.id, randomUUID());
      store.redaction.registerSessionSecret(token);
      const env: NodeJS.ProcessEnv = {
        HSQ_TASK_ID: parent.id,
        HSQ_DELEGATION_URL: `${controller.origin}/api/v1/delegation`,
        HSQ_DELEGATION_TOKEN: token,
        HSQ_PROJECT_ID: 'project',
      };
      cleanups.push(async () => {
        await controller.close();
        manager.dispose();
        store.close();
        rmSync(root, { recursive: true, force: true });
      });
      return { root, dataDir, store, manager, parent, controller, token, env };
    }

    it('operator hsq task remove deletes worktree and history by default and refuses active tasks', async () => {
      initGitRepo(ctx.harness.repoRoot);
      const activeId = await start('active task');
      setRunStatus(ctx.store, activeId, RUN_STATUS.running);
      expect(await run(['remove', activeId])).toBe(2);
      expect(last()).toMatchObject({ code: 'refused', status: 409 });
      expect(ctx.store.getRun(activeId)).toBeDefined();

      const rec = ctx.store.createRun({ title: 'removable', workflow: 'quick-task', task: 'work', steps: [] });
      const wt = await createWorktree(ctx.harness.repoRoot, rec.id, 'main');
      writeFileSync(join(wt.path, 'dirty.txt'), 'uncommitted\n');
      setRunStatus(ctx.store, rec.id, RUN_STATUS.done, {
        finishedAt: '2026-12-01T10:00:00.000Z',
        worktreePath: wt.path,
        branch: wt.branch,
        baseBranch: 'main',
        workspace: undefined,
      });

      const exit = await run(['remove', rec.id]);
      expect(last()).toEqual({
        id: rec.id,
        state: 'complete',
        removedWorktree: true,
        removedHistory: true,
      });
      expect(exit).toBe(0);
      taskRemoveResultSchema.parse(last());
      expect(existsSync(wt.path)).toBe(false);
      expect(ctx.store.getRun(rec.id)).toBeUndefined();
    });

    it('operator hsq task send --ask-seq answers an open ask and rejects a stale askSeq', async () => {
      const id = await start('ask task');
      ctx.store.commitWait(id, makeHumanWait({ id: randomUUID() }));
      setRunStatus(ctx.store, id, RUN_STATUS.waiting);
      ctx.store.eventLog.appendEvent(id, {
        type: 'ask.requested',
        requestId: 'ask-op-1',
        questions: [{ header: 'Choice', question: 'Pick one?' }],
      });
      const askSeq = ctx.store.eventLog.readEvents(id).find((e) => e.type === 'ask.requested')!.seq;

      expect(await run(['send', id, 'Option A', '--ask-seq', String(askSeq + 99)])).toBe(2);
      expect(last()).toMatchObject({ code: 'stale_question', status: 409 });

      const sendSpy = vi.spyOn(ctx.manager, 'sendMessage').mockReturnValue(true);
      try {
        expect(await run(['send', id, 'Option A', '--ask-seq', String(askSeq)])).toBe(0);
        expect(last()).toEqual({ id, delivery: 'delivered' });
      } finally {
        sendSpy.mockRestore();
      }

      // When the session is closed, --ask-seq with --resume forwards askSeq on /continue so a newer
      // question opened between /messages and /continue is refused with stale_question.
      const closedSpy = vi.spyOn(ctx.manager, 'sendMessage').mockReturnValue(false);
      const continueSpy = vi.spyOn(ctx.manager, 'continueRun').mockReturnValue({ ok: true });
      try {
        expect(await run(['send', id, 'Option B', '--ask-seq', String(askSeq), '--resume'])).toBe(0);
        expect(last()).toEqual({ id, delivery: 'resumed' });
        expect(continueSpy).toHaveBeenCalledWith(id, expect.objectContaining({ text: 'Option B' }));

        closedSpy.mockImplementationOnce(() => {
          ctx.store.eventLog.appendEvent(id, {
            type: 'ask.requested',
            requestId: 'ask-op-2',
            questions: [{ header: 'Next', question: 'Newer question?' }],
          });
          return false;
        });
        expect(await run(['send', id, 'Stale answer', '--ask-seq', String(askSeq), '--resume'])).toBe(2);
        expect(last()).toMatchObject({ code: 'stale_question', status: 409 });
      } finally {
        continueSpy.mockRestore();
        closedSpy.mockRestore();
      }
    });

    it('refuses --url and --repo (exit 64) and fails closed on missing or invalid session credentials (exit 2) without calling discover', async () => {
      const validToken = 'a'.repeat(43);
      const validUrl = 'http://127.0.0.1:45123/api/v1/delegation';
      for (const env of [
        { HSQ_TASK_ID: 'task-1', HSQ_DELEGATION_URL: validUrl, HSQ_DELEGATION_TOKEN: validToken },
        { HSQ_TASK_ID: 'task-1' },
        { HSQ_DELEGATION_URL: validUrl },
        { HSQ_DELEGATION_TOKEN: validToken },
      ]) {
        for (const argv of [
          ['--url', 'http://127.0.0.1:4321', 'list'],
          ['list', '--url', 'http://127.0.0.1:4321'],
          ['--repo', '/tmp', 'list'],
          ['list', '--repo', '/tmp'],
        ]) {
          expect(await runTaskCommand(argv, env, io()), `${JSON.stringify(env)} ${argv.join(' ')}`).toBe(64);
          expect(last()).toMatchObject({ code: 'invalid_input', error: expect.stringContaining('--url and --repo') });
        }
      }

      for (const badEnv of [
        { HSQ_TASK_ID: 'task-1' },
        { HSQ_DELEGATION_URL: validUrl },
        { HSQ_DELEGATION_TOKEN: validToken },
        { HSQ_DELEGATION_URL: validUrl, HSQ_DELEGATION_TOKEN: 'too-short' },
        { HSQ_DELEGATION_URL: 'https://evil.example/api/v1', HSQ_DELEGATION_TOKEN: validToken },
      ]) {
        expect(await runTaskCommand(['list'], badEnv, io()), JSON.stringify(badEnv)).toBe(2);
        expect(last()).toMatchObject({ code: 'unauthenticated' });
      }
      expect(ctx.discoveries).toBe(0);

      // Explicitly cleared empty delegation vars outside a task still use operator discovery.
      expect(await runTaskCommand(['list'], { HSQ_DELEGATION_URL: '', HSQ_DELEGATION_TOKEN: '' }, io())).toBe(0);
      expect(ctx.discoveries).toBe(1);
    });

    it('binds inside-task start (--workspace shared, owned+context), list, send (--ask-seq, --resume), wait (park), result (acknowledge), and remove to the session credential', async () => {
      const session = await startSessionFixture();
      const lines: string[] = [];
      let discoveries = 0;
      const runInSession = (argv: string[], extraEnv: NodeJS.ProcessEnv = {}) => runTaskCommand(
        argv,
        { ...session.env, HSQ_URL: 'http://127.0.0.1:1', ...extraEnv },
        {
          stdout: (line) => lines.push(line),
          discover: async () => { discoveries += 1; throw new Error('discover must not run inside a task'); },
        },
      );
      const lastSession = () => JSON.parse(lines.at(-1) ?? 'null') as Record<string, unknown>;

      // 1. start --workspace shared creates a shared supervised worker without discovery,
      // and uses HSQ_COCKPIT_URL for thread URLs while API traffic stays on session controller.
      const cockpitOrigin = 'http://127.0.0.1:43123';
      expect(await runInSession(['start', '--workspace', 'shared', 'review committed diff'], { HSQ_COCKPIT_URL: `${cockpitOrigin}/` })).toBe(0);
      const sharedId = lastSession().id as string;
      expect(lastSession().url).toBe(`${cockpitOrigin}/p/project/tasks/${sharedId}`);
      expect(await runInSession(['status', sharedId], { HSQ_COCKPIT_URL: cockpitOrigin })).toBe(0);
      expect(lastSession().url).toBe(`${cockpitOrigin}/p/project/tasks/${sharedId}`);
      const sharedRec = session.store.getRun(sharedId)!;
      expect(sharedRec.delegation?.role).toBe('worker');
      if (sharedRec.delegation?.role === 'worker') {
        expect(sharedRec.delegation.workspace.kind).toBe('shared');
        expect(sharedRec.delegation.parentRunId).toBe(session.parent.id);
      }

      // 2. start --workspace owned --baseline HEAD --context creates an owned supervised worker.
      expect(await runInSession(['start', '--workspace', 'owned', '--baseline', 'HEAD', '--context', 'focus on parser', 'implement fix'])).toBe(0);
      const ownedId = lastSession().id as string;
      const ownedRec = session.store.getRun(ownedId)!;
      expect(ownedRec.task).toContain('focus on parser');

      // 3. list inside a task returns supervised workers (not filtered out); unrelated task gets 403 denied_scope.
      expect(await runInSession(['list'])).toBe(0);
      expect((lastSession().runs as Array<{ id: string }>).map((r) => r.id).sort()).toEqual([ownedId, sharedId].sort());

      const unrelated = session.store.createRun({ title: 'other', workflow: 'quick-task', task: 'other', steps: [] });
      expect(await runInSession(['status', unrelated.id])).toBe(2);
      expect(lastSession()).toMatchObject({ code: 'denied_scope', status: 403 });

      // 4. send steers a live worker (including --resume without model/effort), answers a pending ask with --ask-seq, and rejects stale askSeq.
      setRunStatus(session.store, ownedId, RUN_STATUS.running);
      expect(await runInSession(['send', ownedId, 'keep going'])).toBe(0);
      expect(lastSession()).toMatchObject({ id: ownedId, delivery: 'deferred' });
      expect(await runInSession(['send', ownedId, 'still live', '--resume'])).toBe(0);
      expect(lastSession()).toMatchObject({ id: ownedId, delivery: 'deferred' });
      expect(await runInSession(['send', ownedId, 'cannot switch model live', '--resume', '--model', 'opus'])).toBe(2);
      expect(lastSession()).toMatchObject({ code: 'incompatible_state', status: 409 });

      session.store.commitWait(ownedId, makeHumanWait({ id: randomUUID() }));
      setRunStatus(session.store, ownedId, RUN_STATUS.waiting);
      session.store.eventLog.appendEvent(ownedId, {
        type: 'ask.requested',
        requestId: 'ask-child-1',
        questions: [{ header: 'Format', question: 'JSON or YAML?' }],
      });
      const childAskSeq = session.store.eventLog.readEvents(ownedId).find((e) => e.type === 'ask.requested')!.seq;
      const answerSpy = vi.spyOn(session.manager, 'answerPendingQuestion').mockImplementation((_id, req) => (
        req.askSeq === childAskSeq
          ? { ok: true, askSeq: childAskSeq, state: 'delivered' }
          : { ok: false, code: 'stale_question', error: 'Question is no longer open' }
      ));
      try {
        expect(await runInSession(['send', ownedId, 'JSON', '--ask-seq', String(childAskSeq + 1)])).toBe(2);
        expect(lastSession()).toMatchObject({ code: 'stale_question', status: 409 });
        expect(await runInSession(['send', ownedId, 'JSON', '--ask-seq', String(childAskSeq)])).toBe(0);
        expect(lastSession()).toEqual({ id: ownedId, delivery: 'delivered' });
      } finally {
        answerSpy.mockRestore();
      }

      // 5. wait inside a task parks when hold ends unmatched, reports waitId + deadline, and deduplicates repeat calls.
      setRunStatus(session.store, sharedId, RUN_STATUS.running);
      const waitId = randomUUID();
      const waitDeadline = '2026-12-05T12:00:00.000Z';
      const isActiveSpy = vi.spyOn(session.manager, 'isActive').mockImplementation((id) => session.store.getRun(id)?.status === RUN_STATUS.running);
      const registerWaitSpy = vi.spyOn(session.manager, 'registerTaskWait').mockImplementation((parentId) => {
        const entry = {
          kind: WAIT_KIND.task,
          id: waitId,
          source: WAIT_SOURCE.agent,
          via: WAIT_VIA['cez-worker-wait'],
          registeredAt: '2026-12-05T11:58:00.000Z',
          deadline: waitDeadline,
          timeoutSeconds: 120,
          phase: WAIT_PHASE.open,
          turnId: 'turn-1',
          mode: 'any' as const,
          ids: [sharedId],
          for: ['settled'] as Array<'settled'>,
          relation: 'supervised' as const,
          revisions: [{ taskId: sharedId, revision: 0 }],
          outcomes: [],
        };
        session.store.commitWait(parentId, entry);
        return entry;
      });
      try {
        expect(await runInSession(['wait', sharedId, '--timeout-seconds', '1'])).toBe(0);
        const parked = lastSession();
        expect(parked).toMatchObject({
          parked: true,
          timedOut: false,
          for: ['settled'],
          waitId,
          deadline: waitDeadline,
          message: expect.stringContaining('End your turn'),
        });
        expect(await runInSession(['wait', sharedId, '--timeout-seconds', '1'])).toBe(0);
        expect(lastSession()).toMatchObject({ parked: true, waitId, deduplicated: true });
      } finally {
        registerWaitSpy.mockRestore();
        isActiveSpy.mockRestore();
      }

      // 6. Materialize owned worker, settle it, test send closed / --resume, result acknowledge, summary, and remove.
      const ownedBefore = session.store.getRun(ownedId)!;
      const ws = ownedWorkspace(ownedBefore.delegation!.role === 'worker' ? ownedBefore.delegation!.workspace : (() => { throw new Error('worker expected'); })());
      await workspaceKinds['owned-isolated'].openForLaunch({
        repoRoot: session.root,
        dataDir: session.dataDir,
        run: ownedBefore,
        parentCwd: session.root,
        firstLaunch: true,
      });
      session.store.updateRun(ownedId, { worktreePath: ws.path, branch: ws.branch });
      session.store.eventLog.appendEvent(ownedId, { type: 'text', text: 'initial progress note' });
      session.store.eventLog.appendEvent(ownedId, { type: 'tool-call', tool: 'Bash', input: { command: 'npm test' } });
      session.store.eventLog.appendEvent(ownedId, { type: 'tool-result', result: 'all tests passed' });
      session.store.eventLog.appendEvent(ownedId, { type: 'text', text: 'line1\nline2\nline3' });
      const gen = session.store.taskExecutions.commitTaskExecutionStart(ownedId, { subject: 'worker' });
      setRunStatus(session.store, ownedId, RUN_STATUS.done);
      session.store.taskExecutions.commitTaskExecutionComplete(ownedId, gen);

      // send without --resume on settled worker -> exit 1 not-delivered; with --resume -> continued.
      expect(await runInSession(['send', ownedId, 'follow up'])).toBe(1);
      expect(lastSession()).toMatchObject({ id: ownedId, delivery: 'not-delivered', reason: 'session closed' });
      const continueSpy = vi.spyOn(session.manager, 'continueRun').mockReturnValue({ ok: true });
      try {
        expect(await runInSession(['send', ownedId, 'reopen it', '--resume', '--model', 'opus', '--effort', 'high'])).toBe(0);
        expect(lastSession()).toEqual({ id: ownedId, delivery: 'resumed' });
        expect(continueSpy).toHaveBeenCalledWith(ownedId, expect.objectContaining({ model: 'opus', effort: 'high' }), true);
      } finally {
        continueSpy.mockRestore();
      }

      // Direct supervisor result acknowledges and clears parentReadiness.
      expect(await runInSession(['result', ownedId])).toBe(0);
      expect(taskResultSchema.parse(lastSession())).toMatchObject({ taskId: ownedId, settled: true, source: 'live' });
      expect(session.store.getRun(session.parent.id)?.workerAcknowledgements?.some((a) => a.workerId === ownedId)).toBe(true);

      // Inside-task log reads bounded transcript pages via GET /runs/:id/history (retaining tool calls,
      // tool results, and multiple assistant messages), refuses --follow (exit 64), and denies unrelated runs.
      const beforeLogCount = lines.length;
      expect(await runInSession(['log', ownedId])).toBe(0);
      const logLines = lines.slice(beforeLogCount).map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(logLines.map((entry) => entry.type)).toEqual(['text', 'tool-call', 'tool-result', 'text']);
      expect(logLines[0]).toMatchObject({ type: 'text', text: 'initial progress note' });
      expect(logLines[1]).toMatchObject({ type: 'tool-call', tool: 'Bash' });
      expect(logLines[2]).toMatchObject({ type: 'tool-result', result: 'all tests passed' });
      expect(logLines[3]).toMatchObject({ type: 'text', text: 'line1\nline2\nline3' });
      const sinceSeq = logLines[1]!.seq as number;
      const beforeSinceCount = lines.length;
      expect(await runInSession(['log', ownedId, '--since', String(sinceSeq)])).toBe(0);
      const sinceLines = lines.slice(beforeSinceCount).map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(sinceLines.map((entry) => entry.type)).toEqual(['tool-result', 'text']);
      expect(await runInSession(['log', ownedId, '--follow'])).toBe(64);
      expect(lastSession()).toMatchObject({ code: 'invalid_input' });
      expect(await runInSession(['log', unrelated.id])).toBe(2);
      expect(lastSession()).toMatchObject({ code: 'denied_scope', status: 403 });

      // Typed getTaskSummary operation reads paginated summary lines.
      const sessionCockpit = cockpitForSession(session.controller.origin!, session.token, 'project');
      const page1 = taskSummaryPageSchema.parse(await getTaskSummary(sessionCockpit, { id: ownedId, offset: 1, limit: 2 }));
      expect(page1).toMatchObject({ taskId: ownedId, text: 'line1\nline2', nextOffset: 3 });

      // Task-actor diff --stat uses server GET /runs/:id/changes under the per-target diff right, and denies unrelated runs.
      writeFileSync(join(ws.path, 'uncommitted.txt'), 'keep me\n++plus\n---sep\n');
      expect(await runInSession(['diff', ownedId, '--stat'])).toBe(0);
      expect(lastSession()).toMatchObject({
        id: ownedId,
        files: [{ path: 'uncommitted.txt', status: 'added', adds: 3, dels: 0 }],
      });
      expect(await runInSession(['diff', unrelated.id, '--stat'])).toBe(2);
      expect(lastSession()).toMatchObject({ code: 'denied_scope', status: 403 });

      // Direct supervisor result --diff gets inline diff from the single POST /result/acknowledge call.
      expect(await runInSession(['result', ownedId, '--diff', '--max-chars', '500'])).toBe(0);
      expect(taskResultSchema.parse(lastSession())).toMatchObject({
        taskId: ownedId,
        settled: true,
        source: 'live',
        diff: { state: 'available', patch: expect.stringContaining('uncommitted.txt') },
      });

      // Task-actor remove defaults discardWork: false -> 409 + work (exit 1) when worktree has uncommitted files.
      expect(await runInSession(['remove', ownedId])).toBe(1);
      const blocked = taskRemoveResultSchema.parse(lastSession());
      expect(blocked).toMatchObject({
        id: ownedId,
        state: 'incomplete',
        removedWorktree: false,
        removedHistory: false,
        work: { uncommittedFiles: 1 },
      });

      // With --discard-work -> removes worktree (exit 0), keeps history and retained result.
      expect(await runInSession(['remove', ownedId, '--discard-work'])).toBe(0);
      const discarded = taskRemoveResultSchema.parse(lastSession());
      expect(discarded).toEqual({
        id: ownedId,
        state: 'complete',
        removedWorktree: true,
        removedHistory: false,
      });
      expect(existsSync(ws.path)).toBe(false);
      expect(session.store.getRun(ownedId)).toBeDefined();

      // Retained result stays readable via hsq task result after deletion too.
      expect(discoveries).toBe(0);
    });

    it('settles an orphaned worker whose processes died after recovery when the supervisor runs hsq task result', async () => {
      const session = await startSessionFixture({ realManager: true });
      const lines: string[] = [];
      const runInSession = (argv: string[]) => runTaskCommand(argv, session.env, { stdout: (line) => lines.push(line) });
      const lastSession = () => JSON.parse(lines.at(-1) ?? 'null') as Record<string, unknown>;

      const child = session.store.createOwnedRun(
        {
          title: 'orphaned work',
          task: 'orphaned work',
          workflow: 'quick-task',
          runner: 'claude',
          steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
        },
        session.parent.id,
        randomUUID(),
        {
          role: 'worker',
          permissions: [],
          parentRunId: session.parent.id,
          workspace: {
            ownerRunId: randomUUID(),
            resourceId: randomUUID(),
            kind: 'shared',
            path: session.root,
            hostRunId: session.parent.id,
            baselineSha: execFileSync('git', ['-C', session.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
          },
        },
        'b'.repeat(64),
        () => undefined,
      );
      const childId = child.id;

      // Simulate an orphaned worker recovered after crash: run failed mid-step, private execution
      // proof is still phase=starting, and its recorded controller process is already gone.
      const generation = session.store.taskExecutions.commitTaskExecutionStart(childId, { subject: 'worker' });
      writeFileSync(join(session.dataDir, 'runs', `${childId}.processes.json`), JSON.stringify({
        generation,
        controller: { pid: 2_147_483_001, startToken: '100' },
        processes: [],
      }));
      session.store.updateStep(childId, 'task', { status: STEP_STATUS.failed, startedAt: new Date().toISOString() });
      setRunStatus(session.store, childId, RUN_STATUS.failed, { error: 'controller crashed' });

      // Sanity check: read-only GET /runs/:id/result sees settled: false before acknowledge runs.
      const rawGet = await fetch(`${session.controller.origin}/api/v1/runs/${childId}/result`, {
        headers: { authorization: `Bearer ${session.token}` },
      });
      expect(rawGet.status).toBe(200);
      expect(taskResultSchema.parse(await rawGet.json())).toMatchObject({ taskId: childId, settled: false, partial: true });

      // Supervisor calls hsq task result -> posts /result/acknowledge -> settles orphan and acknowledges!
      const exit = await runInSession(['result', childId]);
      expect(exit, JSON.stringify(lastSession())).toBe(0);
      expect(taskResultSchema.parse(lastSession())).toMatchObject({ taskId: childId, settled: true, partial: true, status: RUN_STATUS.failed });
      expect(session.store.taskExecutions.readTaskExecution(childId)).toMatchObject({ generation, phase: 'complete' });
      expect(session.store.getRun(session.parent.id)?.workerAcknowledgements?.some((a) => a.workerId === childId)).toBe(true);
    });

    it('task-actor getTaskResult uses a single POST /result/acknowledge for plain and --diff reads', async () => {
      const taskId = randomUUID();
      const baseResult = (includeDiff: boolean): TaskResult => ({
        taskId,
        revision: 2,
        observedAt: new Date().toISOString(),
        source: 'live',
        status: RUN_STATUS.done,
        outcome: 'completed',
        lastExecutionOutcome: 'completed',
        settled: true,
        partial: false,
        workspace: { kind: 'shared', state: 'available' },
        cleanup: 'retained',
        summary: { state: 'available', text: 'acknowledged rev 2', source: 'assistant', seq: 3, truncated: false, totalLines: 1 },
        head: { state: 'unavailable', reason: 'unverified' },
        diff: includeDiff
          ? { state: 'available', bytes: 4, truncated: false, patch: '+ok\n', patchTruncated: false }
          : { state: 'available', bytes: 4, truncated: false },
        artifacts: { state: 'available', items: [], truncated: false },
      });
      const calls: string[] = [];
      const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        const parsed = new URL(String(url));
        calls.push(`${method} ${parsed.pathname}${parsed.search}`);
        if (method === 'POST' && parsed.pathname.endsWith('/result/acknowledge')) {
          const result = baseResult(parsed.searchParams.get('includeDiff') === '1');
          return new Response(JSON.stringify({
            taskId,
            revision: result.revision,
            acknowledged: true,
            observedAt: new Date().toISOString(),
            result,
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('unexpected', { status: 500 });
      }) as typeof fetch;

      const cockpit = cockpitForSession('http://127.0.0.1:49999', 'a'.repeat(43), 'project', mockFetch);
      const plain = await getTaskResult(cockpit, { id: taskId });
      expect(plain).toMatchObject({ revision: 2, settled: true });
      expect(calls).toEqual([`POST /api/v1/runs/${taskId}/result/acknowledge`]);

      calls.length = 0;
      const withDiff = await getTaskResult(cockpit, { id: taskId, includeDiff: true, maxChars: 128 });
      expect(withDiff).toMatchObject({ revision: 2, settled: true, diff: { state: 'available', patch: '+ok\n' } });
      expect(calls).toEqual([`POST /api/v1/runs/${taskId}/result/acknowledge?includeDiff=1&maxChars=128`]);
    });
  });
});
