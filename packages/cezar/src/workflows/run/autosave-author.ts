import { NEUTRAL_AUTHOR } from '../../autosave-commit.ts';
import { githubLoginAuthor } from '../../core/github-login-runtime.ts';
import { githubAgentsLogin } from '../../core/github-logins.ts';
import type { Home } from '../../home/home.ts';
import type { RunRecord } from '../../runs/store.ts';

/** Whose work a save holds when no session of the task is there to tell: the login of the
 *  task's last launch, or the project's Agents login for a task that had no session. Undefined is
 *  the host login. When Squawk cannot read the setting, the author is neutral, so the save never
 *  credits the host by mistake. */
export function autosaveAuthor(
  run: Pick<RunRecord, 'agentsLogin' | 'steps'> | undefined, repoRoot: string, home: Home,
): { name: string; email: string } | undefined {
  if (run?.agentsLogin) return githubLoginAuthor(run.agentsLogin);
  // A launch records its login unless that is the host login.
  if (run?.steps.some(step => step.sessionId)) return undefined;
  try {
    const login = githubAgentsLogin(home, repoRoot);
    return login && githubLoginAuthor(login.account);
  } catch { return NEUTRAL_AUTHOR; }
}

/** The task's warning after a save with the neutral author. */
export const NEUTRAL_AUTHOR_WARNING = `warning: Squawk cannot read the project's Agents login, so this autosave has the author ${NEUTRAL_AUTHOR.name} <${NEUTRAL_AUTHOR.email}>. Check Settings → GitHub login`;
