import type { PluginMarketplaceEntry, PluginMarketplaceFormat } from '@open-mercato/cezar-contract/plugin-marketplace';
import { productIdentity } from '../../home/identity.ts';
import { satisfiesRange } from '../../plugin/semver.ts';
import type { GithubDetail, GithubItem } from './github-source.ts';
import type { NpmDetail, NpmItem } from './npm-source.ts';
import { githubTier, npmTier } from './provenance.ts';
import type { Listed } from './source-reader.ts';

type ListedPackage = Listed<NpmItem, NpmDetail>;
type ListedRepository = Listed<GithubItem, GithubDetail>;

/**
 * One list of both sources (spec 2026-12-25-plugin-marketplace § Discovery). A package and a
 * repository become one entry only when each names the other; an unproved claim changes neither.
 */
export function mergeListings(
  packages: readonly ListedPackage[], repositories: readonly ListedRepository[], squawkVersion: string,
): PluginMarketplaceEntry[] {
  const byFullName = new Map(repositories.map(repository => [repository.item.fullName.toLowerCase(), repository]));
  const paired = new Set<ListedRepository>();
  const npmEntries = packages.map(listed => {
    const repository = byFullName.get(listed.detail?.repository?.toLowerCase() ?? '');
    const proved = repository?.detail?.packageName === listed.item.name ? repository : undefined;
    if (proved) paired.add(proved);
    return npmEntry(listed, proved, squawkVersion);
  });
  const githubEntries = repositories.filter(repository => !paired.has(repository)).map(repository => githubEntry(repository, squawkVersion));
  return [...npmEntries, ...githubEntries];
}

function npmEntry({ item, detail }: ListedPackage, repository: ListedRepository | undefined, squawkVersion: string): PluginMarketplaceEntry {
  return {
    id: `npm:${item.name}`,
    name: item.name,
    description: item.description,
    version: item.version,
    tier: npmTier(item.name),
    format: detail ? 'npm' : 'unchecked',
    ...compatibility(detail?.squawkEngine ?? null, squawkVersion),
    deprecated: detail?.deprecated ?? null,
    npm: { name: item.name, url: `https://www.npmjs.com/package/${item.name}`, integrity: detail?.integrity ?? null },
    github: repository ? githubLink(repository.item) : null,
    ...install(item.name),
  };
}

function githubEntry({ item, detail }: ListedRepository, squawkVersion: string): PluginMarketplaceEntry {
  const format = githubFormat(detail);
  return {
    id: `github:${item.fullName}`,
    name: item.fullName,
    description: item.description,
    version: detail?.version ?? null,
    tier: githubTier(item),
    format,
    ...compatibility(detail?.squawkEngine ?? null, squawkVersion),
    deprecated: null,
    npm: null,
    github: githubLink(item),
    ...(format === 'source-only' ? { installSource: null, installCommand: null } : install(githubUrl(item))),
  };
}

function githubFormat(detail: GithubDetail | null): PluginMarketplaceFormat {
  if (!detail) return 'unchecked';
  return detail.prebuilt ? 'prebuilt' : 'source-only';
}

function compatibility(squawkEngine: string | null, squawkVersion: string) {
  return { squawkEngine, compatible: squawkEngine !== null && satisfiesRange(squawkVersion, squawkEngine) };
}

const githubUrl = ({ fullName }: GithubItem): string => `https://github.com/${fullName}`;

function githubLink(item: GithubItem) {
  return { fullName: item.fullName, url: githubUrl(item), stars: item.stars };
}

function install(source: string) {
  return { installSource: source, installCommand: `${productIdentity().command} plugins install ${source}` };
}
