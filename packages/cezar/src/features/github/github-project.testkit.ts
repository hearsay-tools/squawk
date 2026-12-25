import { HOST_LOGIN, type GithubProject } from './github-cli.ts';

/** The project of a driver call that uses the host login. */
export const hostProject = (repoRoot: string): GithubProject => ({ repoRoot, login: HOST_LOGIN });
