import { BUILT_IN_RUNNER_IDS } from './built-in-runner-ids.testkit.ts';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AUTOSAVE_INTERVAL_MS } from '../workflows/run.ts';
import { withOwnedInputRun } from './worker-parity.testkit.ts';
import { waitForProduct } from '../workflows/fixture-manager.testkit.ts';

const FOREIGN = 'fix/1004-x';
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// hearsay-tools/cezarion#1004, on every HARNESS_ADAPTERS native wire: an agent
// that checks another branch out in its task worktree must not find
// `Squawk autosave` on it when the session settles. Registered as R78 (initial
// run, `run finalize`) and R79 (Continue, `turn end`; its first settle also
// pins the positive cell, a commit on the task branch, and its periodic case
// a timer commit that leaves the turn-end flush nothing to save) in the parity
// guard.
describe('harness parity — autosave on an agent-checked-out branch (#1004)', () => {
  for (const backend of BUILT_IN_RUNNER_IDS) {
    for (const continuation of [false, true]) {
      it(`${backend} ${continuation ? 'R79 continuation turn end' : 'R78 initial run finalize'} leaves work on another branch uncommitted and reports it`, async () => {

        try {
          await withOwnedInputRun(backend, 'baseline', async ({ store, manager, runId }) => {
            const notes = () => store.eventLog.readEvents(runId).flatMap(event => event.type === 'note' ? [String(event.message)] : []);
            manager.enqueueOwnedRun(runId);
            await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
            const { worktreePath: dir, branch: taskBranch } = store.getRun(runId)!;
            const git = (args: string[]) => execFileSync('git', args, { cwd: dir!, encoding: 'utf8' }).trim();
            expect(taskBranch).toMatch(/^cez\//);
            if (continuation) {
              writeFileSync(join(dir!, 'first.txt'), 'commit me\n');
              manager.finish(runId);
              await waitForProduct(manager, store, () => !manager.isActive(runId));
              expect(git(['log', '-1', '--format=%s', taskBranch!])).toBe('squawk autosave (run finalize)');
              const sha = git(['rev-parse', '--short', taskBranch!]);
              const committed = `run finalize: Squawk autosave committed ${sha} on ${taskBranch}; to fold it into your own commits while it is HEAD, run \`git reset --soft ${sha}~1\``;
              expect(notes()).toContain(committed);
              expect(manager.continueRun(runId, { text: 'mock:baseline' }).ok).toBe(true);
              await waitForProduct(manager, store, () => manager.isActive(runId) && store.getRun(runId)?.status === 'waiting');
            }
            git(['checkout', '-q', '-b', FOREIGN]);
            const tip = git(['rev-parse', 'HEAD']);
            writeFileSync(join(dir!, 'progress.txt'), 'keep me uncommitted\n');

            expect(manager.finish(runId)).toBe(true);
            await waitForProduct(manager, store, () => !manager.isActive(runId));

            expect(git(['rev-parse', FOREIGN])).toBe(tip);
            expect(git(['status', '--porcelain']).split('\n')).toContain('?? progress.txt');
            const reason = continuation ? 'turn end' : 'run finalize';
            const skipped = new RegExp(`${escape(reason)}: \\d+ changed path\\(s\\) left uncommitted on ${escape(FOREIGN)}; ` +
              `Squawk does not autosave on a branch other than the task branch ${escape(taskBranch!)}`);
            expect(notes().some(message => skipped.test(message))).toBe(true);
          });
        } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
      }, 60_000);
    }

    // Review on hearsay-tools/cezarion#1111: the timer commits the last work, so the
    // Continue's turn-end flush finds a clean tree and reports nothing; the timer's own first
    // commit has a note.
    it(`${backend} R79 continuation periodic commit followed by a clean turn end is reported`, async () => {

      vi.stubEnv('HSQ_AUTOSAVE', '1');
      const intervals = vi.spyOn(globalThis, 'setInterval');
      try {
        await withOwnedInputRun(backend, 'baseline', async ({ store, manager, runId }) => {
          const notes = () => store.eventLog.readEvents(runId).flatMap(event => event.type === 'note' ? [String(event.message)] : []);
          manager.enqueueOwnedRun(runId);
          await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
          const { worktreePath: dir, branch: taskBranch } = store.getRun(runId)!;
          const git = (args: string[]) => execFileSync('git', args, { cwd: dir!, encoding: 'utf8' }).trim();
          expect(manager.finish(runId)).toBe(true);
          await waitForProduct(manager, store, () => !manager.isActive(runId));
          intervals.mockClear();
          expect(manager.continueRun(runId, { text: 'mock:baseline' }).ok).toBe(true);
          await waitForProduct(manager, store, () => manager.isActive(runId) && store.getRun(runId)?.status === 'waiting');
          // The Continue's own timer, fired by hand instead of after 90 s.
          const tick = intervals.mock.calls.filter(call => call[1] === AUTOSAVE_INTERVAL_MS).at(-1)?.[0];
          expect(tick).toBeTypeOf('function');
          writeFileSync(join(dir!, 'periodic.txt'), 'commit me\n');
          (tick as () => void)();
          await waitForProduct(manager, store, () => notes().some(message => message.startsWith('periodic: ')));
          expect(git(['log', '-1', '--format=%s', taskBranch!])).toBe('squawk autosave (periodic)');
          const sha = git(['rev-parse', '--short', taskBranch!]);

          expect(manager.finish(runId)).toBe(true);
          await waitForProduct(manager, store, () => !manager.isActive(runId));

          expect(git(['rev-parse', '--short', taskBranch!])).toBe(sha);
          expect(notes().filter(message => message.includes('periodic'))).toEqual([
            `periodic: Squawk autosave committed ${sha} on ${taskBranch}; to fold it into your own commits while it is HEAD, run \`git reset --soft ${sha}~1\``]);
        });
      } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
    }, 60_000);
  }
});
