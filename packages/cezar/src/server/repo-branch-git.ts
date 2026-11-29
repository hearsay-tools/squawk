/**
 * The `git` runner of branch classification: at most `GIT_CONCURRENCY` processes at once, across
 * every repository and request.
 */
import { git as runGit, type GitResult } from '../git-command.ts';

/** How many `git` processes this module runs at once, across every repository and request. A
 *  repository with thousands of branches otherwise gets one process per branch at the same
 *  moment (hearsay-tools/cezarion#2029). */
const GIT_CONCURRENCY = 6;
let gitRunning = 0;
const gitWaiters: Array<() => void> = [];

async function gitSlot(): Promise<() => void> {
  if (gitRunning < GIT_CONCURRENCY) gitRunning++;
  else await new Promise<void>((resolve) => gitWaiters.push(resolve));
  // A released slot passes straight to the next waiter, so `gitRunning` never drops under it.
  return () => {
    const next = gitWaiters.shift();
    if (next) next();
    else gitRunning--;
  };
}

export async function git(cwd: string, args: string[]): Promise<GitResult> {
  const release = await gitSlot();
  try {
    return await runGit(cwd, args);
  } finally {
    release();
  }
}
