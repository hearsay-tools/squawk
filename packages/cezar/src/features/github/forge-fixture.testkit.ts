import type { ForgeProjectClient, ForgeRemote } from '../../core/forge-registry.ts';
import { projectForgeOf, TEST_GITHUB_REMOTE } from '../../server/forge-fixture.testkit.ts';
import type { ProjectForgeResolver } from '../../server/project-forge.ts';
import { createGithubForge } from './github-forge.ts';
import { createGithubProjectClient } from './github.ts';

/** Customizes a GitHub project client for one test root without rebuilding a forge definition. */
export type GithubClientOverride = (
  client: ForgeProjectClient,
  input: { repoRoot: string; remote: ForgeRemote },
) => ForgeProjectClient;

/**
 * The GitHub forge for every root, whatever its remote: the server tests' replacement for the
 * GitHub driver injection. A test passes an optional client override; the default is the real client.
 */
export function githubProjectForge(
  override?: GithubClientOverride,
  remote: ForgeRemote = TEST_GITHUB_REMOTE,
): ProjectForgeResolver {
  const open = override
    ? (input: { repoRoot: string; remote: ForgeRemote }) => override(createGithubProjectClient(input), input)
    : createGithubProjectClient;
  return projectForgeOf(createGithubForge(open), remote);
}
