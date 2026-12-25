import { NEUTRAL_AUTHOR } from '../../autosave-commit.ts';
import { githubLoginAuthor } from '../../core/github-login-runtime.ts';
import { githubAgentsLogin } from '../../core/github-logins.ts';
import type { Home } from '../../home/home.ts';

/** Whose work a save holds when no session of the task is there to tell: the login that the task's
 *  last launch recorded (null for the host), else the project's Agents login, else the host (undefined). When nothing
 *  tells which login that was, the author is neutral, so the save never credits the host. */
export function autosaveAuthor(
  recorded: { login: string; id: number } | null | undefined, repoRoot: string, home: Home,
): { name: string; email: string } | undefined {
  if (recorded !== undefined) return recorded ? githubLoginAuthor(recorded) : undefined;
  try {
    const choice = githubAgentsLogin(home, repoRoot);
    return choice && githubLoginAuthor(choice.login.account);
  } catch { return NEUTRAL_AUTHOR; }
}

/** The task's warning after a save with the neutral author. */
export const NEUTRAL_AUTHOR_WARNING = `warning: Squawk cannot read the project's Agents login, so this autosave has the author ${NEUTRAL_AUTHOR.name} <${NEUTRAL_AUTHOR.email}>. Check Settings → GitHub login`;
