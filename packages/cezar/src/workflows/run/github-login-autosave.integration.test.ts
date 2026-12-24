import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../features/github/built-in-forges.testkit.ts';
import { BOT, githubLoginFixture, HOST_USER, type Account } from '../../core/github-login.testkit.ts';
import { createActiveRun } from '../active-run.ts';
import { WorktreeAutosave } from './worktree-autosave.ts';

let f: ReturnType<typeof githubLoginFixture>;
let worktree: string;
beforeEach(() => {
  f = githubLoginFixture();
  worktree = join(f.root, 'wt');
  f.git(['worktree', 'add', '-q', '-b', 'cez/test', worktree]);
});
afterEach(() => f.dispose());

/** The author of the commit that an autosave makes. `launched` is what this session's launch resolved. */
async function savedBy(launched: Account | undefined | 'no launch', recorded?: Account): Promise<string> {
  const context = {
    repoRoot: f.repo, dataDir: f.dataDir, home: f.home,
    store: { getRun: () => ({ branch: 'cez/test', ...(recorded ? { agentsLogin: recorded } : {}) }), eventLog: { appendEvent: vi.fn() } },
    work: { track: (_name: string, task: Promise<void>) => task },
  } as never;
  const autosave = new WorktreeAutosave(context, { holdForMaintenance: () => () => undefined, reapTerminalScratch: () => undefined, releaseSlot: () => undefined, trackTurn: () => undefined });
  const run = createActiveRun({ cwd: worktree, pendingHumanAsk: false, autonomous: false });
  if (launched !== 'no launch') run.liveSession.captureAgentsLogin(launched);
  writeFileSync(join(worktree, 'work'), 'done');
  await autosave.saveWorktree('run', run, 'run finalize');
  expect(f.git(['log', '-1', '--format=%s'], worktree)).toMatch(/autosave/);
  return f.git(['log', '-1', '--format=%an|%ae|%cn'], worktree);
}
const BOT_AUTHOR = `${BOT.login}|${BOT.id}+${BOT.login}@users.noreply.github.com|${BOT.login}`;

describe('the author of an autosave', () => {
  it('is the login of the launch, with no token and over a host author variable', async () => {
    vi.stubEnv('GIT_AUTHOR_NAME', 'Host User');
    await expect(savedBy(BOT)).resolves.toBe(BOT_AUTHOR);
    expect(f.calls()).toEqual([]);
  });

  it('stays the host when the session launched with the host login and the setting changed later', async () => {
    f.select();
    await expect(savedBy(undefined)).resolves.toBe('Host User|host@example.com|Host User');
  });

  it('is the login of the last launch when this launch stopped on its login', async () => {
    f.select(HOST_USER);
    await expect(savedBy('no launch', BOT)).resolves.toBe(BOT_AUTHOR);
  });

  it('is the selected login when no launch succeeded', async () => {
    f.select();
    await expect(savedBy('no launch')).resolves.toBe(BOT_AUTHOR);
  });
});
