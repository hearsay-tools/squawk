import type { ForgeRemote } from '../../core/forge-registry.ts';
import { projectForgeOf, TEST_GITHUB_REMOTE } from '../../server/forge-fixture.testkit.ts';
import type { ProjectForgeResolver } from '../../server/project-forge.ts';
import { createGithubForge, type GithubDriverFactory } from './github-forge.ts';
import { createGithubDriver } from './github.ts';

/**
 * The GitHub forge for every root, whatever its remote: the server tests' replacement for the
 * GitHub driver injection. A test passes a fake driver factory; the default is the real driver.
 */
export function githubProjectForge(
  driverFactory: GithubDriverFactory = createGithubDriver,
  remote: ForgeRemote = TEST_GITHUB_REMOTE,
): ProjectForgeResolver {
  return projectForgeOf(createGithubForge(driverFactory), remote);
}
