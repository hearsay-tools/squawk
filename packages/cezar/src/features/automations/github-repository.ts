import { assertBackgroundCurrent } from './background.ts';
import { forgeForRemote, type ForgeProjectLogin, type ProjectLogins } from '../../core/forge-registry.ts';

export interface GithubRepositoryName { owner: string; repo: string }

/**
 * The repository a project's GitHub polls read. `owner`/`repo` come from the `origin` URL text,
 * which keeps the old name after a rename; GitHub search answers an old `repo:` qualifier with
 * HTTP 422 and some lists with nothing (hearsay-tools/cezarion#3326). `canonical` asks GitHub for
 * the current name and `forget` drops the cached answer.
 */
export interface GithubRepository extends GithubRepositoryName {
  canonical?: () => Promise<GithubRepositoryName>;
  forget?: () => void;
}

/** A GitHub answer that can mean the name is no longer the repository's. */
export function isRepositoryNameMiss(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const stderr = 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
  return /HTTP 404|HTTP 422|Not Found|Validation Failed|Could not resolve to a Repository/i.test(`${error.message}\n${stderr}`);
}

/** The project's GitHub repository, or undefined when `origin` is not on github.com. `login` is the
 *  project's Cockpit login; absent for the host login. */
export function githubRepository(
  root: string,
  remote: string | undefined,
  logins: ProjectLogins,
  resolve?: (root: string, remote: GithubRepositoryName) => Promise<GithubRepositoryName | null>,
  forget?: (repoRoot: string) => void,
): (GithubRepository & { login?: ForgeProjectLogin }) | undefined {
  const match = forgeForRemote(remote);
  if (!match || match.forge.id !== 'github') return undefined;
  const fallback: GithubRepositoryName = { owner: match.remote.owner, repo: match.remote.repo };
  const login = logins(match.forge);
  const client = resolve === undefined || forget === undefined
    ? match.forge.open({ repoRoot: root, remote: match.remote, login })
    : undefined;
  const canonicalRepository = client?.canonicalRepository;
  const forgetRepository = client?.forgetRepository;
  const canonical = resolve
    ? async () => (await resolve(root, fallback)) ?? fallback
    : canonicalRepository
      ? async () => (await canonicalRepository()) ?? fallback
      : undefined;
  const forgetFn = forget
    ? () => forget(root)
    : forgetRepository
      ? () => forgetRepository()
      : undefined;
  return {
    ...fallback,
    ...(login ? { login } : {}),
    ...(canonical ? { canonical } : {}),
    ...(forgetFn ? { forget: forgetFn } : {}),
  };
}

/**
 * Runs `read` under the repository's canonical name. When GitHub refuses that name, asks for the
 * name again and, only if it changed, runs `read` once more under the new one.
 */
export async function readUnderCanonicalName<T>(
  repository: GithubRepository,
  read: (name: GithubRepositoryName) => Promise<T>,
): Promise<T> {
  const first = await nameOf(repository);
  try {
    return await read(first);
  } catch (error) {
    if (!repository.canonical || !repository.forget || !isRepositoryNameMiss(error)) throw error;
    repository.forget();
    const next = await nameOf(repository);
    if (sameName(next, first)) throw error;
    return await read(next);
  }
}

async function nameOf(repository: GithubRepository): Promise<GithubRepositoryName> {
  assertBackgroundCurrent();
  return repository.canonical ? await repository.canonical() : { owner: repository.owner, repo: repository.repo };
}

function sameName(a: GithubRepositoryName, b: GithubRepositoryName): boolean {
  return `${a.owner}/${a.repo}`.toLowerCase() === `${b.owner}/${b.repo}`.toLowerCase();
}
