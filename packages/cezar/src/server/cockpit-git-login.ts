import { resolveGithubCockpitGitEnv } from '../core/github-login-runtime.ts';
import type { ForgeUsedToken } from '../core/forge-registry.ts';
import type { ProjectContext } from './project-context.ts';

/** The environment to set over the process environment, undefined for the host login; or why the login cannot be used. */
export type GitLoginEnv = UsableGitLogin | { ok: false; error: string };
export interface UsableGitLogin { ok: true; env: Record<string, string | undefined> | undefined; usedToken?: () => ForgeUsedToken }

/** Gives a `git` action its login. An action asks before it changes anything. `remote` tells which remote it uses when that can be another one than `origin`. */
export type GitLogin = (remote?: () => Promise<string>) => Promise<GitLoginEnv>;

/** The project's Cockpit login, for `git` in `checkout`. */
export function cockpitGitLogin({ root, dataDir, home }: Pick<ProjectContext, 'root' | 'dataDir' | 'home'>, checkout = root): GitLogin {
  return async remote => {
    try { return { ok: true, env: undefined, ...await resolveGithubCockpitGitEnv(root, dataDir, home, checkout, remote) }; }
    catch (error) { return { ok: false, error: messageOf(error) }; }
  };
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/**
 * Run a `git` that uses the remote, with the login `as`. When it fails and GitHub refuses the token
 * that it used, it runs once more with a new token. `login` gives the login again: a login, level or
 * repository that changed in that time stops the second run.
 */
export async function gitOnRemote<T extends { exited?: boolean }>(as: UsableGitLogin, login: () => Promise<GitLoginEnv>, run: (env: UsableGitLogin['env']) => Promise<T>): Promise<{ ok: true; result: T } | { ok: false; error: string }> {
  try {
    const used = as.usedToken?.();
    const result = await run(as.env);
    if (!used || !result.exited || !await used.replaceRefused()) return { ok: true, result };
    const again = await login();
    if (!again.ok) return again;
    return { ok: true, result: again.env?.GH_CONFIG_DIR === as.env?.GH_CONFIG_DIR ? await run(again.env) : result };
  } catch (error) { return { ok: false, error: messageOf(error) }; }
}
