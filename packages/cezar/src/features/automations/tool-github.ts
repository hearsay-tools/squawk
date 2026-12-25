import type { ProjectLogins } from '@hearsay-tools/squawk/plugin';
import { getRepoInfo } from '../../core/git.ts';
import { githubRepository, type GithubRepository } from './github-repository.ts';
import { GithubPoller } from './github-poller.ts';

/** The repository a project's automations poll, and the poller with the project's Cockpit login. */
export async function projectGithub(root: string, logins: ProjectLogins): Promise<(GithubRepository & { poller: GithubPoller }) | undefined> {
  const found = githubRepository(root, (await getRepoInfo(root))?.remote, logins);
  if (!found) return undefined;
  const { login, ...repository } = found;
  return { ...repository, poller: new GithubPoller({ login }) };
}
