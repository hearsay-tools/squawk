import { testHome } from '../home/test-home.testkit.ts';
import { unused } from './unused.testkit.ts';
import { createActiveRun } from './active-run.ts';
import { WorktreeAutosave } from './run/worktree-autosave.ts';
import { TrackedWork } from './run/tracked-work.ts';
import { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorktree } from '../git-worktree.ts';
import { RunStore } from '../runs/store.ts';
import { noRunners } from '../core/runners-under-test.testkit.ts';

const run = promisify(execFile);
const GIT_ID = ['-c', 'user.name=test', '-c', 'user.email=test@local'];
// The fixture reads Git directly, so a test's PATH shim reaches only the save.
const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();

/**
 * hearsay-tools/cezarion#1004: each turn-end / run-finalize save that commits or leaves work
 * behind says so in a cockpit note. Of the periodic commits only the first one in a process gets
 * a note. The agent learns of a commit from the notice in `run/input-notices.test.ts`. The
 * runner-wire matrix for the same rule is R78/R79 (core/harness-autosave-branch.test.ts).
 */
describe('autosave report in the cockpit (#1004)', () => {
  let repoRoot: string;
  let dataDir: string;
  let store: RunStore;
  let manager: WorktreeAutosave;
  let runId: string;
  let worktreePath: string;
  let branch: string;
  let bin: string | undefined;

  const git = (args: string[]) => run(realGit, args, { cwd: worktreePath });
  const out = async (args: string[]) => (await git(args)).stdout.trim();
  const notes = (id = runId) => store.eventLog.readEvents(id).flatMap(event => event.type === 'note' ? [String(event.message)] : []);

  beforeEach(async () => {
    repoRoot = mkdtempSync(join(tmpdir(), 'cez-autosave-report-'));
    await run('git', ['init', '-q', '-b', 'main'], { cwd: repoRoot });
    await run('git', ['config', 'gc.auto', '0'], { cwd: repoRoot });
    await run('git', ['config', 'maintenance.auto', 'false'], { cwd: repoRoot });
    writeFileSync(join(repoRoot, 'a.txt'), 'base\n');
    await run('git', ['add', '-A'], { cwd: repoRoot });
    await run('git', [...GIT_ID, 'commit', '-q', '-m', 'base'], { cwd: repoRoot });
    dataDir = join(repoRoot, '.ai/squawk');
    store = RunStore.open(dataDir);
    manager = new WorktreeAutosave({ createRunner: noRunners, home: testHome(), store, repoRoot, dataDir, work: new TrackedWork(),
      semaphore: new WorkspaceSemaphore({ home: testHome() }), disposed: () => false }, unused<ConstructorParameters<typeof WorktreeAutosave>[1]>('autosave host'));
    runId = store.createRun({ title: 't', workflow: 'quick-task', task: 't', steps: [] }).id;
    const wt = await createWorktree(repoRoot, runId, 'main');
    worktreePath = wt.path;
    branch = wt.branch;
    store.updateRun(runId, { worktreePath, branch });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (bin) rmSync(bin, { recursive: true, force: true });
    bin = undefined;
    manager.dispose();
    store.persistence.flush();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it('reports a turn-end commit on the task branch with its sha and the fold-back command', async () => {
    writeFileSync(join(worktreePath, 'work.txt'), 'progress\n');

    await manager.saveWorktree(runId, createActiveRun({ cwd: worktreePath, pendingHumanAsk: false, autonomous: false }), 'turn end');

    const sha = await out(['rev-parse', '--short', 'HEAD']);
    expect(await out(['log', '-1', '--format=%s'])).toBe('squawk autosave (turn end)');
    const message = `turn end: Squawk autosave committed ${sha} on ${branch}; to fold it into your own commits while it is HEAD, run \`git reset --soft ${sha}~1\``;
    expect(notes()).toContain(message);
  });

  it.runIf(process.platform !== 'win32')('still reports a commit whose sha cannot be read back', async () => {
    bin = mkdtempSync(join(tmpdir(), 'cez-autosave-report-bin-'));
    writeFileSync(join(bin, 'git'), [
      '#!/bin/sh',
      // Any abbreviation: the save shortens the commit it wrote, never a re-read HEAD.
      'case " $* " in *" rev-parse --short "*) echo "fatal: shim" >&2; exit 128;; esac',
      `exec ${JSON.stringify(realGit)} "$@"`,
      '',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    writeFileSync(join(worktreePath, 'work.txt'), 'progress\n');

    await manager.saveWorktree(runId, createActiveRun({ cwd: worktreePath, pendingHumanAsk: false, autonomous: false }), 'turn end');

    expect(await out(['log', '-1', '--format=%s'])).toBe('squawk autosave (turn end)');
    const message = `turn end: Squawk autosave committed on ${branch} (sha unavailable); to fold it into your own commits while it is HEAD, run \`git reset --soft HEAD~1\``;
    expect(notes()).toContain(message);
  });

  it('leaves run-finalize work uncommitted on another branch and says so', async () => {
    await git(['checkout', '-q', '-b', 'fix/1004-x']);
    const tip = await out(['rev-parse', 'HEAD']);
    writeFileSync(join(worktreePath, 'work.txt'), 'progress\n');

    await manager.saveWorktree(runId, createActiveRun({ cwd: worktreePath, pendingHumanAsk: false, autonomous: false }), 'run finalize');

    expect(await out(['rev-parse', 'HEAD'])).toBe(tip);
    expect((await git(['status', '--porcelain'])).stdout).toBe('?? work.txt\n');
    const message = `run finalize: 1 changed path(s) left uncommitted on fix/1004-x; Squawk does not autosave on a branch other than the task branch ${branch}`;
    expect(notes()).toContain(message);
  });

  it('names a detached HEAD instead of a branch', async () => {
    await git(['checkout', '-q', '--detach']);
    writeFileSync(join(worktreePath, 'work.txt'), 'progress\n');

    await manager.saveWorktree(runId, createActiveRun({ cwd: worktreePath, pendingHumanAsk: false, autonomous: false }), 'turn end');

    const message = `turn end: 1 changed path(s) left uncommitted on detached HEAD; Squawk does not autosave on a branch other than the task branch ${branch}`;
    expect(notes()).toContain(message);
  });

  const autosaveNotes = () => notes().filter(message => message.includes('autosave'));
  const save = async (reason: 'periodic' | 'turn end', file: string) => {
    writeFileSync(join(worktreePath, file), 'progress\n');
    await manager.saveWorktree(runId, createActiveRun({ cwd: worktreePath, pendingHumanAsk: false, autonomous: false }), reason);
    return out(['rev-parse', '--short', 'HEAD']);
  };
  const committed = (reason: string, sha: string) =>
    `${reason}: Squawk autosave committed ${sha} on ${branch}; to fold it into your own commits while it is HEAD, run \`git reset --soft ${sha}~1\``;

  // A note every 90 s would flood the timeline.
  it('notes only the first periodic commit of a process, beside every turn-end commit', async () => {
    const first = await save('periodic', 'one.txt');
    expect(await out(['log', '-1', '--format=%s'])).toBe('squawk autosave (periodic)');
    const second = await save('turn end', 'two.txt');
    const third = await save('periodic', 'three.txt');

    expect(new Set([first, second, third]).size).toBe(3);
    expect(autosaveNotes()).toEqual([committed('periodic', first), committed('turn end', second)]);
  });

  it('keeps a periodic skip silent', async () => {
    await git(['checkout', '-q', '-b', 'fix/1004-x']);
    const tip = await out(['rev-parse', 'HEAD']);
    // Same rule as the closing flushes: nothing lands on the agent's branch. The closing flush
    // reports the skip with the final path count.
    await save('periodic', 'more.txt');
    expect(await out(['rev-parse', 'HEAD'])).toBe(tip);
    expect((await git(['status', '--porcelain'])).stdout).toBe('?? more.txt\n');
    expect(autosaveNotes()).toEqual([]);
  });

  // The refusal now has two causes; the note must not claim conflicts that are not there.
  it('says an unfinished merge, not only conflicts, can refuse the save', async () => {
    await git(['checkout', '-q', '-b', 'side']);
    writeFileSync(join(worktreePath, 'b.txt'), 'side\n');
    await git(['add', '-A']);
    await git([...GIT_ID, 'commit', '-q', '-m', 'side']);
    await git(['checkout', '-q', branch]);
    await git([...GIT_ID, 'merge', '-q', '--no-commit', '--no-ff', 'side']);
    const tip = await out(['rev-parse', branch]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await manager.saveWorktree(runId, createActiveRun({ cwd: worktreePath, pendingHumanAsk: false, autonomous: false }), 'turn end');

    expect(await out(['rev-parse', branch])).toBe(tip);
    expect(notes()).toContain(`turn end autosave refused: unresolved conflicts or an unfinished merge, cherry-pick or revert; working files remain in ${worktreePath}`);
  });

  it('writes nothing when there is nothing to save', async () => {
    await manager.saveWorktree(runId, createActiveRun({ cwd: worktreePath, pendingHumanAsk: false, autonomous: false }), 'turn end');

    expect(notes()).toEqual([]);
  });

  it('keeps committing on whatever HEAD is for a run with no recorded branch', async () => {
    const legacy = store.createRun({ title: 'legacy', workflow: 'quick-task', task: 't', steps: [] }).id;
    store.updateRun(legacy, { worktreePath });
    await git(['checkout', '-q', '-b', 'fix/1004-x']);
    writeFileSync(join(worktreePath, 'work.txt'), 'progress\n');

    await manager.saveWorktree(legacy, createActiveRun({ cwd: worktreePath, pendingHumanAsk: false, autonomous: false }), 'run finalize');

    expect(await out(['log', '-1', '--format=%s', 'fix/1004-x'])).toBe('squawk autosave (run finalize)');
    const sha = await out(['rev-parse', '--short', 'HEAD']);
    expect(notes(legacy)).toEqual([expect.stringContaining(`run finalize: Squawk autosave committed ${sha} on fix/1004-x;`)]);
  });
});
