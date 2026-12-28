import '../features/jobs/jobs.testkit.ts';
import '../built-in-launch-parts.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { TurnBookkeeper } from './run/turn-bookkeeping.ts';
import { TrackedWork } from './run/tracked-work.ts';
import type { RunModuleContext } from './run/types.ts';
import { fixedSkillCatalog } from '../core/runner-skill-fixture.testkit.ts';
import '../core/created-runners.testkit.ts';
import { createFixtureManager, drainFixtureManagers, fixtureWorkSettled, removeFixtureRepo } from './fixture-manager.testkit.ts';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sessionInstructions } from '../session-instructions.ts';
import { artifactInstructions } from '../task-files/lifecycle.ts';
import { jobInstructions } from '../features/jobs/command.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import type { WorkflowDef } from './types.ts';
import {
  RunManager,
  composeSystemPrompt,
  makeRunTitle,
  resolveExtraSystemPrompt,
} from './run.ts';
import { createRunner } from '../core/runner-registry.ts';
import { RunMemory } from './run/run-memory.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { onRunWrite } from '../runs/lifecycle-listeners.testkit.ts';

sealTestRunners(claudeRunner);

// Publication guidance is additive for both fresh sessions and Continue; the
// full prompt assertions below must still pin the session instructions.
// hearsay-tools/cezarion#1234: the sessions below have Squawk's tools, so they are taught the tools.
// The dry run's Claude reports its native subagents (hearsay-tools/cezarion#2431).
const SESSION_CONTRACT = composeSystemPrompt(artifactInstructions('available'), jobInstructions(), sessionInstructions({ taskDir: true, nativeSubagents: true }));
const run = promisify(execFile);
const GIT_ID = ['-c', 'user.name=test', '-c', 'user.email=test@local'];
const TERMINAL = new Set(['done', 'review', 'failed', 'cancelled']);

/**
 * Resolves with the run once it is terminal, on the store's own `run` event. The hang guard opens
 * when the run leaves `queued`, so it times this run's work and never a slot another run holds
 * (hearsay-tools/cezarion#1316).
 */
function runSettled(store: RunStore, id: string): Promise<RunRecord> {
  return new Promise((resolve, reject) => {
    let guard: ReturnType<typeof setTimeout> | undefined;
    const finish = (settle: () => void): void => {
      stopCheck();
      clearTimeout(guard);
      settle();
    };
    function check(record: RunRecord | undefined = store.getRun(id)): void {
      if (record?.id !== id) return;
      if (TERMINAL.has(record.status)) return finish(() => resolve(record));
      if (record.status === 'queued' || guard) return;
      // bound: one dry-run run (a worktree, one mock turn, a `true` check) took about 3 s at
      // load 11; 20 s covers a host several times busier and stays under the 30 s test timeout.
      guard = setTimeout(() => finish(() => reject(new Error(`run did not finish in time (status ${store.getRun(id)?.status})`))), 20_000);
    }
    const stopCheck = onRunWrite(store.lifecycle, check);
    check();
  });
}

/** Precedence table (R2 2.3): per-run override REPLACES the config default. */
describe('resolveExtraSystemPrompt', () => {
  it.each([
    ['neither set', undefined, undefined, undefined],
    ['config only', undefined, 'Config prompt', 'Config prompt'],
    ['override only', 'Override prompt', undefined, 'Override prompt'],
    ['both set — override wins outright', 'Override prompt', 'Config prompt', 'Override prompt'],
    ['blank override does not shadow the config default', '   ', 'Config prompt', 'Config prompt'],
    ['override is trimmed', '  Override prompt  ', undefined, 'Override prompt'],
    ['both blank', '', '   ', undefined],
  ] as const)('%s', (_name, override, configDefault, expected) => {
    expect(resolveExtraSystemPrompt(override, configDefault)).toBe(expected);
  });
});

/** Fixed part order: skill body → extra prompt → session instructions. */
describe('composeSystemPrompt', () => {
  const H = 'SESSION CONTRACT';
  it.each([
    ['contract only', [undefined, undefined, H], H],
    ['skill + contract (the pre-2.3 composition, unchanged)', ['SKILL BODY', undefined, H], `SKILL BODY\n\n---\n\n${H}`],
    ['extra + contract', [undefined, 'EXTRA', H], `EXTRA\n\n---\n\n${H}`],
    ['skill + extra + contract', ['SKILL BODY', 'EXTRA', H], `SKILL BODY\n\n---\n\nEXTRA\n\n---\n\n${H}`],
    ['blank parts drop out', ['', '   ', H], H],
  ] as const)('%s', (_name, parts, expected) => {
    expect(composeSystemPrompt(...parts)).toBe(expected);
  });
});

describe('skill-aware task naming (#432)', () => {
  const skillWorkflow: WorkflowDef = {
    name: '(planned)',
    source: 'built-in',
    steps: [{ id: 'task', name: 'om-auto-review-pr', skill: 'om-auto-review-pr', prompt: '{{task}}' }],
  };

  it('names GitHub tasks before clipping, not the skill or quoted issue body', () => {
    const issue = 'Fix GitHub issue #1350: [Task]: Review the plan for offline sync\n\nhttps://github.com/o/r/issues/1350';
    expect(makeRunTitle(issue, skillWorkflow)).toBe('1350: Review the plan for offline sync');
    expect(makeRunTitle(`${issue}\n\n---\n\nQuoted body`, skillWorkflow)).toBe('1350: Review the plan for offline sync');
    expect(makeRunTitle(`${issue} Check retry limits`, skillWorkflow)).toBe('1350: Check retry limits — Review the plan for offline sync');
    expect(makeRunTitle(`${issue}\n\nCheck retry limits`, skillWorkflow)).toBe('1350: Check retry limits — Review the plan for offline sync');
    const long = makeRunTitle(`${issue} ${'a'.repeat(90)}`, skillWorkflow);
    expect(long).toHaveLength(80);
    expect(long).toMatch(/… — Review the plan for offline sync$/);
    expect(makeRunTitle('Address GitHub pull request #32: Fix rendering', skillWorkflow)).toBe('32: Fix rendering');
  });

  it('leads with the number for argument-only tasks (task auto-naming spec)', () => {
    expect(makeRunTitle('432', skillWorkflow)).toBe('432: /om-auto-review-pr');
  });

  it('rewrites a user-supplied skill command with a numeric argument to number-first', () => {
    expect(makeRunTitle('/om-auto-review-pr 432', skillWorkflow)).toBe('432: /om-auto-review-pr');
    // A non-numeric argument keeps the full command, number still leads.
    expect(makeRunTitle('/om-auto-review-pr 432 and check CI', skillWorkflow)).toBe(
      '432: /om-auto-review-pr 432 and check CI',
    );
  });

  it('keeps the legacy task-only fallback when no skill is selected', () => {
    const workflow: WorkflowDef = {
      name: 'quick-task',
      source: 'built-in',
      steps: [{ id: 'task', prompt: '{{task}}' }],
    };
    expect(makeRunTitle('Fix the login bug', workflow)).toBe('Fix the login bug');
    // A referenced PR/issue leads the title even without a skill.
    expect(makeRunTitle('review pr 437 with autofix', workflow)).toBe('437: review pr 437 with autofix');
    // A bare number without a skill stays bare — no `469: 469`.
    expect(makeRunTitle('469', workflow)).toBe('469');
    expect(makeRunTitle('#469', workflow)).toBe('#469');
  });
});

/**
 * End-to-end through the real engine with HSQ_DRY_RUN=1: the config default
 * and the per-run override must reach the claude CLI's argv verbatim
 * (`--append-system-prompt`, captured via the mock's HSQ_MOCK_ARGS_FILE hook)
 * and be echoed on the RunRecord.
 */
describe('systemPrompt end-to-end (dry run)', () => {
  const CONFIG_PROMPT = 'CONFIG-DEFAULT: always write tests first.';
  const OVERRIDE_PROMPT = 'PER-RUN OVERRIDE: answer in bullet points.';
  const SKILL_DESCRIPTION = 'Review a pull request by number and report actionable findings.';
  const SKILL_BODY = 'Inspect the selected pull request and review its diff.';
  let repoRoot: string;
  let argsFile: string;
  let store: RunStore;
  let manager: RunManager;
  const savedEnv: Record<string, string | undefined> = {};

  /** A committed repo with the suite's config default and its one skill. */
  async function seedRepo(prefix: string): Promise<string> {
    const root = mkdtempSync(join(tmpdir(), prefix));
    await run('git', ['init', '-q', '-b', 'main'], { cwd: root });
    await run('git', ['config', 'gc.auto', '0'], { cwd: root });
    await run('git', ['config', 'maintenance.auto', 'false'], { cwd: root });
    writeFileSync(join(root, 'a.txt'), 'one\n');
    await run('git', ['add', '-A'], { cwd: root });
    await run('git', [...GIT_ID, 'commit', '-q', '-m', 'base'], { cwd: root });
    mkdirSync(join(root, '.ai/squawk'), { recursive: true });
    mkdirSync(join(root, '.ai/skills/om-auto-review-pr'), { recursive: true });
    writeFileSync(
      join(root, '.ai/skills/om-auto-review-pr/SKILL.md'),
      `---\nname: om-auto-review-pr\ndescription: ${SKILL_DESCRIPTION}\n---\n${SKILL_BODY}\n`,
      'utf8',
    );
    writeFileSync(
      join(root, '.ai/squawk', 'config.json'),
      JSON.stringify({ systemPrompt: CONFIG_PROMPT }),
      'utf8',
    );
    return root;
  }

  beforeAll(async () => {
    repoRoot = await seedRepo('cez-sysprompt-');
    argsFile = join(repoRoot, 'mock-args.ndjson');
    savedEnv.HSQ_DRY_RUN = process.env.HSQ_DRY_RUN;
    savedEnv.HSQ_MOCK_ARGS_FILE = process.env.HSQ_MOCK_ARGS_FILE;
    savedEnv.HSQ_AUTONAME = process.env.HSQ_AUTONAME;
    process.env.HSQ_DRY_RUN = '1';
    // Dry-run skips naming by default (canned titles would clobber honest
    // heuristics in demos/e2e); '1' forces the mock path for these tests.
    process.env.HSQ_AUTONAME = '1';
    process.env.HSQ_MOCK_ARGS_FILE = argsFile;
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
    // Cap 1 (workspace-level since step 2.5) serializes the suite's runs.
    manager = createFixtureManager(store, repoRoot, { home: testHome(),
      skillCatalog: fixedSkillCatalog([{ id: 'om-auto-review-pr', name: 'Review PR', description: SKILL_DESCRIPTION, path: join(repoRoot, '.ai/skills/om-auto-review-pr/SKILL.md'), scope: 'repo' }]),
      semaphore: new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 1 } }),
    });
  });

  afterAll(async () => {
    await drainFixtureManagers(repoRoot);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    store.persistence.flush();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  // Agent step + trailing check. The prompt's `mock:cezar-done` makes the mock's turn signal done, which
  // completes the agent step (hearsay-tools/cezarion#1620), so the run reaches a terminal status
  // instead of parking at `waiting`.
  const workflow: WorkflowDef = {
    name: 'sysprompt-test',
    source: 'built-in',
    steps: [
      { id: 'work', prompt: '{{task}} mock:cezar-done' },
      { id: 'verify', command: 'true' },
    ],
  };

  const skillWorkflow: WorkflowDef = {
    name: '(planned)',
    source: 'built-in',
    steps: [
      { id: 'review', name: 'om-auto-review-pr', skill: 'om-auto-review-pr', prompt: '{{task}} mock:cezar-done' },
      { id: 'verify', command: 'true' },
    ],
  };

  /** Every run here starts on a free slot. A run an earlier test left queued would run first,
   *  on this test's time (hearsay-tools/cezarion#1316). */
  function expectNoLiveRun(): void {
    expect(store.queries.listRuns().filter((record) => !TERMINAL.has(record.status)).map((record) => record.task)).toEqual([]);
  }

  /** Returns once the run is terminal and the bookkeeping it started (turn-end markers, the
   *  namer) has landed. */
  async function runToEnd(
    input: { task: string; systemPrompt?: string },
    selectedWorkflow: WorkflowDef = workflow,
  ): Promise<string> {
    expectNoLiveRun();
    writeFileSync(argsFile, '', 'utf8'); // fresh capture per run
    const record = manager.startRun(selectedWorkflow, input);
    await runSettled(store, record.id);
    await fixtureWorkSettled(repoRoot);
    return record.id;
  }

  function capturedSystemPrompt(index = 0): string {
    const lines = readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(lines.length).toBeGreaterThan(index);
    const argv = JSON.parse(lines[index] as string) as string[];
    const idx = argv.indexOf('--append-system-prompt');
    expect(idx).toBeGreaterThanOrEqual(0);
    return argv[idx + 1] as string;
  }

  it('no override: the config default reaches the CLI and is echoed on the record', async () => {
    const id = await runToEnd({ task: 'do the thing' });
    const record = store.getRun(id);
    expect(record?.status).toMatch(/^(done|review)$/);
    expect(record?.systemPrompt).toBe(CONFIG_PROMPT);
    const prompt = capturedSystemPrompt();
    // Composition: extra prompt first (no skill on this step), contract last.
    expect(prompt).toBe(composeSystemPrompt(CONFIG_PROMPT, SESSION_CONTRACT));
  }, 30_000);

  /**
   * These tests call the turn-end and namer seams directly. Their records come from `startRun`,
   * so title and reference extraction run as in production, but on a manager that never starts a
   * run: an executing run would race the seam under test, and on the one-slot manager above,
   * their five runs queued ahead of the next test's run and spent its time
   * (hearsay-tools/cezarion#1316).
   */
  describe('direct seam drives (no run executes)', () => {
    let seamRoot: string;
    let seamStore: RunStore;
    let seamManager: RunManager;
    const seamMemory = new RunMemory();
    let bookkeeper: TurnBookkeeper;
    const seamWork = new TrackedWork();

    beforeAll(async () => {
      seamRoot = await seedRepo('cez-sysprompt-seams-');
      seamStore = RunStore.open(join(seamRoot, '.ai/squawk'));
      seamManager = createFixtureManager(seamStore, seamRoot, { home: testHome(),
        work: seamWork,
        semaphore: new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 0 } }),
      });
      const context: RunModuleContext = { createRunner, home: testHome(), store: seamStore, repoRoot: seamRoot, dataDir: join(seamRoot, '.ai/squawk'),
        semaphore: new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 0 } }), work: seamWork, disposed: () => false };
      bookkeeper = new TurnBookkeeper(
        context,
        { active: new Map() },
        { runSkills: { enabledSkills: () => [] }, workerExecutions: { trackTurn: (_id, task) => { seamWork.track('turn', task); } } },
        seamMemory,
      );
    });

    afterAll(async () => {
      await removeFixtureRepo(seamRoot);
    });

    it('live refresh: the namer applies turn context through the mock (direct drive)', async () => {
      const record = seamManager.startRun(skillWorkflow, { task: '437' });
      await bookkeeper.autoNameRun(record.id, 'om-auto-review-pr', '437', {
        turnText: 'fixed the watchdog race',
        diffStat: '2 files, +10 -3',
      });
      const after = seamStore.getRun(record.id);
      expect(after?.titleSummary).toBe('437: implementing cr fixes');
      expect(after?.titleOrigin).toBe('auto');
      expect(after?.prNumber).toBe(437);
    }, 30_000);

    it('turn-end refresh skips under HSQ_DRY_RUN and when the toggle or ownership forbids it', async () => {
      const seam = bookkeeper;
      const record = seamManager.startRun(skillWorkflow, { task: '437' });

      // Dry-run guard (without the HSQ_AUTONAME=1 force): no key is recorded,
      // the namer is never consulted.
      const forced = process.env.HSQ_AUTONAME;
      delete process.env.HSQ_AUTONAME;
      await seam.maybeRefreshTitle(record.id, 'made real progress on the fix');
      expect(seamMemory.read(record.id, 'namerKey')).toBeUndefined();
      process.env.HSQ_AUTONAME = forced;

      // Outside dry-run, a fast-failing fake binary guards against real spawns.
      const savedDry = process.env.HSQ_DRY_RUN;
      const savedBin = process.env.HSQ_CLAUDE_BIN;
      const savedToggle = process.env.HSQ_TITLE_UPDATES;
      delete process.env.HSQ_DRY_RUN;
      process.env.HSQ_CLAUDE_BIN = '/nonexistent/cez-test-claude';
      try {
        // Env default OFF → skip before any runner call.
        process.env.HSQ_TITLE_UPDATES = '0';
        await seam.maybeRefreshTitle(record.id, 'more progress');
        expect(seamMemory.read(record.id, 'namerKey')).toBeUndefined();

        // Toggle ON but the title is user-owned → skip.
        process.env.HSQ_TITLE_UPDATES = '1';
        seamStore.updateRun(record.id, { title: 'Mine', titleSummary: 'Mine', titleOrigin: 'user' });
        await seam.maybeRefreshTitle(record.id, 'even more progress');
        expect(seamMemory.read(record.id, 'namerKey')).toBeUndefined();

        // Namer-owned + toggle ON → the key is recorded (the call itself fails
        // fast on the fake binary and leaves the title as-is), and the SAME
        // inputs never record twice.
        seamStore.updateRun(record.id, { titleOrigin: 'auto' });
        await seam.maybeRefreshTitle(record.id, 'progress worth naming');
        expect(seamMemory.read(record.id, 'namerKey')).toContain('progress worth naming');
      } finally {
        if (savedDry === undefined) delete process.env.HSQ_DRY_RUN;
        else process.env.HSQ_DRY_RUN = savedDry;
        if (savedBin === undefined) delete process.env.HSQ_CLAUDE_BIN;
        else process.env.HSQ_CLAUDE_BIN = savedBin;
        if (savedToggle === undefined) delete process.env.HSQ_TITLE_UPDATES;
        else process.env.HSQ_TITLE_UPDATES = savedToggle;
      }
    }, 30_000);

    it('marker declarations outrank the namer (spec 2026-07-18-task-ref-markers)', async () => {
      const record = seamManager.startRun(skillWorkflow, { task: '437' });
      await bookkeeper.recordTurnEnd(record.id, 'Working on it.\nHSQ:PR=500\nHSQ:TITLE=implementing marker refs');
      let after = seamStore.getRun(record.id);
      expect(after?.prNumber).toBe(500);
      expect(after?.titleSummary).toBe('500: implementing marker refs');
      expect(after?.titleOrigin).toBe('marker');
      // A namer answer landing later (mock: "implementing cr fixes" + pr 437)
      // must not displace the agent's own declaration.
      await bookkeeper.autoNameRun(record.id, 'om-auto-review-pr', '437', {
        turnText: 'fixed the watchdog race',
        diffStat: '2 files, +10 -3',
      });
      after = seamStore.getRun(record.id);
      expect(after?.titleSummary).toBe('500: implementing marker refs');
      expect(after?.titleOrigin).toBe('marker');
      expect(after?.prNumber).toBe(500);
    }, 30_000);

    it('keeps explicit PR precedence when the prompt also names an issue', async () => {
      const record = seamManager.startRun(skillWorkflow, { task: 'Review PR #900 for issue #1200' });
      await bookkeeper.recordTurnEnd(record.id, 'HSQ:TITLE=reviewing the change');
      expect(seamStore.getRun(record.id)?.titleSummary).toBe('900: reviewing the change');
    }, 30_000);

    it('keeps the originating issue in a follow-up title marker', async () => {
      const record = seamManager.startRun(skillWorkflow, { task: 'Fix issue #1200' });
      await bookkeeper.recordTurnEnd(record.id, 'HSQ:ISSUE=1200\nHSQ:PR=1210');
      await bookkeeper.recordTurnEnd(record.id, 'HSQ:ISSUE=1216\nHSQ:TITLE=fixing issue attribution');
      const after = seamStore.getRun(record.id);
      expect(after?.issueNumber).toBe(1200);
      expect(after?.titleSummary).toBe('1200: fixing issue attribution');
    }, 30_000);
  });

  it('mock:refs end to end: markers set the record, silence the wrong chip, and stay out of the transcript', async () => {
    const id = await runToEnd({ task: 'do the thing mock:refs mock:cezar-done' });
    const after = store.getRun(id);
    expect(after?.prNumber).toBe(4242);
    expect(after?.issueNumber).toBe(17);
    expect(after?.titleSummary).toBe('4242: implementing marker refs');
    expect(after?.titleOrigin).toBe('marker');
    // The mock's transcript references pull/123, but the agent declared PR
    // 4242 — a contradicting candidate must NOT become the chip (the #777
    // failure class), and the created tier stays empty (nothing was created).
    expect(after?.referencedPullRequestUrl).toBeUndefined();
    expect(after?.pullRequestUrl).toBeUndefined();
    // Marker lines are protocol noise — stripped from persisted v1 text.
    const textEvents = store.eventLog.readEvents(id).filter((e) => e.type === 'text');
    expect(textEvents.length).toBeGreaterThan(0);
    for (const event of textEvents) {
      expect(String(event.text)).not.toMatch(/^HSQ:(?:PR|ISSUE|TITLE)=/m);
    }
  }, 30_000);

  it('a user rename made before the namer answers is never overwritten', async () => {
    expectNoLiveRun();
    writeFileSync(argsFile, '', 'utf8');
    const record = manager.startRun(skillWorkflow, { task: '437' });
    // What PATCH /api/v1/runs/:id does, synchronously after creation:
    store.updateRun(record.id, { title: 'My name', titleSummary: 'My name', titleOrigin: 'user' });

    await runSettled(store, record.id);
    // The namer this run started has answered once the fixture's work settles, so the title is final.
    await fixtureWorkSettled(repoRoot);
    const after = store.getRun(record.id);
    expect(after?.titleSummary).toBe('My name');
    expect(after?.titleOrigin).toBe('user');
  }, 30_000);

  it('override: replaces the config default in argv and in the record echo', async () => {
    const id = await runToEnd({ task: 'do the thing', systemPrompt: OVERRIDE_PROMPT });
    const record = store.getRun(id);
    expect(record?.systemPrompt).toBe(OVERRIDE_PROMPT);
    const prompt = capturedSystemPrompt();
    expect(prompt).toBe(composeSystemPrompt(OVERRIDE_PROMPT, SESSION_CONTRACT));
    expect(prompt).not.toContain(CONFIG_PROMPT);
  }, 30_000);

  it('sends a native skill trigger with numeric task context and no skill body', async () => {
    const id = await runToEnd({ task: '432' }, skillWorkflow);
    const record = store.getRun(id);

    expect(record?.title).toBe('432: /om-auto-review-pr');
    // Step-0 extraction persisted the reference (skill-hint → PR).
    expect(record?.prNumber).toBe(432);
    // The fire-and-forget namer replaces the heuristic with the mock's short
    // title (task auto-naming spec); runToEnd returns once it has answered.
    const named = store.getRun(id);
    expect(named?.titleSummary).toBe('432: implementing cr fixes');
    expect(named?.titleOrigin).toBe('auto');

    expect(capturedSystemPrompt()).toBe(composeSystemPrompt(CONFIG_PROMPT, SESSION_CONTRACT));
    expect(capturedSystemPrompt()).not.toContain(SKILL_BODY);

    // The mock writes the actual first user message it received into the run
    // worktree, proving the argument is still the runner's user prompt rather
    // than being swallowed by title construction.
    const worktreePath = record?.worktreePath;
    if (!worktreePath) throw new Error('run did not create its worktree');
    // The step's prompt adds `mock:cezar-done` after the task, so the step signals done.
    expect(readFileSync(join(worktreePath, 'notes.md'), 'utf8')).toContain('/om-auto-review-pr 432 mock:cezar-done');
  }, 30_000);

});

/** The notes folder and the lifecycle tools ride in every session's system prompt. */
describe('session instructions (dry run)', () => {
  const CONFIG_PROMPT = 'CONFIG-DEFAULT: always write tests first.';
  let repoRoot: string;
  let argsFile: string;
  let store: RunStore;
  let manager: RunManager;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    repoRoot = mkdtempSync(join(tmpdir(), 'cez-followup-gate-'));
    argsFile = join(repoRoot, 'mock-args.ndjson');
    savedEnv.HSQ_DRY_RUN = process.env.HSQ_DRY_RUN;
    savedEnv.HSQ_MOCK_ARGS_FILE = process.env.HSQ_MOCK_ARGS_FILE;
    process.env.HSQ_DRY_RUN = '1';
    process.env.HSQ_MOCK_ARGS_FILE = argsFile;
    await run('git', ['init', '-q', '-b', 'main'], { cwd: repoRoot });
    await run('git', ['config', 'gc.auto', '0'], { cwd: repoRoot });
    await run('git', ['config', 'maintenance.auto', 'false'], { cwd: repoRoot });
    writeFileSync(join(repoRoot, 'a.txt'), 'one\n');
    await run('git', ['add', '-A'], { cwd: repoRoot });
    await run('git', [...GIT_ID, 'commit', '-q', '-m', 'base'], { cwd: repoRoot });
    mkdirSync(join(repoRoot, '.ai/squawk'), { recursive: true });
    writeFileSync(
      join(repoRoot, '.ai/squawk', 'config.json'),
      JSON.stringify({ systemPrompt: CONFIG_PROMPT }),
      'utf8',
    );
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
    // Cap 1 (workspace-level since step 2.5) serializes the suite's runs.
    manager = createFixtureManager(store, repoRoot, { home: testHome(),
      semaphore: new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 1 } }),
    });
  });

  afterAll(async () => {
    await drainFixtureManagers(repoRoot);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    store.persistence.flush();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  const workflow: WorkflowDef = {
    name: 'gate-probe',
    description: 'one step, no skill',
    source: 'built-in',
    steps: [{ id: 'work', name: 'Work', prompt: '{{task}}' }],
  };

  async function runToEnd(input: { task: string }): Promise<string> {
    writeFileSync(argsFile, '', 'utf8');
    const record = manager.startRun(workflow, input);
    const terminal = new Set(['done', 'review', 'failed', 'cancelled']);
    const deadline = Date.now() + 20_000;
    while (!terminal.has(store.getRun(record.id)?.status ?? '')) {
      if (Date.now() > deadline) throw new Error('run did not finish in time');
      await new Promise((r) => setTimeout(r, 100));
    }
    return record.id;
  }

  const capturedSystemPrompt = (index = 0): string => {
    const lines = readFileSync(argsFile, 'utf8').trim().split('\n');
    const argv = JSON.parse(lines[index] as string) as string[];
    return argv[argv.indexOf('--append-system-prompt') + 1] as string;
  };

  it('names the notes folder and the lifecycle tools, and no handoff file', async () => {
    const id = await runToEnd({ task: 'do the thing mock:cezar-done' });
    expect(capturedSystemPrompt()).toContain('`HSQ_TASK_DIR` is a folder that outlives this session and its worktree.');
    expect(capturedSystemPrompt()).not.toMatch(/HANDOFF_FILE|handoff file|Resume notes|Progress log/);
    // hearsay-tools/cezarion#1234: the lifecycle rides in the same contract, as Squawk tool calls.
    expect(capturedSystemPrompt()).toContain('call squawk_done');
    expect(capturedSystemPrompt()).toContain('kind "timer" to re-check later');
    // The task-reference markers too (spec 2026-07-18-task-ref-markers).
    expect(capturedSystemPrompt()).toContain('HSQ:PR=<number>');
    expect(capturedSystemPrompt()).toContain('Declare each PR this task opens, even when it opens several.');
    expect(capturedSystemPrompt()).toContain('Earlier declarations remain associated with the task; the last declaration selects the current subject.');
    expect(capturedSystemPrompt()).toContain('HSQ:ISSUE=<number>');
    expect(capturedSystemPrompt()).toContain('HSQ:TITLE=');
    expect(statSync(join(repoRoot, '.ai/squawk/runs', `${id}-notes`)).isDirectory()).toBe(true);
    expect(existsSync(join(repoRoot, '.ai/squawk/runs', `${id}.handoff.md`))).toBe(false);
  }, 30_000);

});
