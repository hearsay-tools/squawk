import { resolveGithubCockpitGitEnv } from '../core/github-login-runtime.ts';
import type { ProjectContext } from './project-context.ts';

/** The environment to set over the process environment, undefined for the host login; or why the login cannot be used. */
export type GitLoginEnv = { ok: true; env: Record<string, string | undefined> | undefined } | { ok: false; error: string };

/** Gives a `git` action its login. An action asks before it changes anything. `remote` tells which remote it uses when that can be another one than `origin`. */
export type GitLogin = (remote?: () => Promise<string>) => Promise<GitLoginEnv>;

/** The project's Cockpit login, for `git` in `checkout`. */
export function cockpitGitLogin({ root, dataDir, home }: Pick<ProjectContext, 'root' | 'dataDir' | 'home'>, checkout = root): GitLogin {
  return async remote => {
    try { return { ok: true, env: await resolveGithubCockpitGitEnv(root, dataDir, home, checkout, remote) }; }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  };
}
