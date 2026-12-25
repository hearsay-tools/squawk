import type { PluginMarketplaceEntry, PluginMarketplaceFormat } from '@open-mercato/cezar-contract/plugin-marketplace';
import { productIdentity } from '../../home/identity.ts';
import { defaultPluginId } from '../../plugin/manifest.ts';
import { satisfiesRange } from '../../plugin/semver.ts';
import type { GithubDetail, GithubItem } from './github-source.ts';
import type { NpmDetail, NpmItem } from './npm-source.ts';
import { githubTier, npmTier } from './provenance.ts';
import type { Listed } from './source-reader.ts';

type ListedPackage = Listed<NpmItem, NpmDetail>;
type ListedRepository = Listed<GithubItem, GithubDetail>;

/** What both sources list for one query. */
export interface Listings {
  readonly packages: readonly ListedPackage[];
  readonly repositories: readonly ListedRepository[];
}

/**
 * One list of both sources (spec 2026-12-25-plugin-marketplace § Discovery). A package and a
 * repository become one entry only when each names the other; an unproved claim changes neither.
 * `saved` holds the lists without a query: a match finds its other side there too.
 */
export function mergeListings(matched: Listings, saved: Listings, squawkVersion: string): PluginMarketplaceEntry[] {
  const packages = union(matched.packages, saved.packages, ({ item }) => item.name);
  const repositories = union(matched.repositories, saved.repositories, ({ item }) => item.fullName.toLowerCase());
  const matches = new Set<ListedPackage | ListedRepository>([...matched.packages, ...matched.repositories]);
  const paired = new Set<ListedRepository>();
  const npmEntries = [...packages.values()].flatMap(listed => {
    const repository = repositories.get(listed.detail?.repository?.toLowerCase() ?? '');
    const proved = repository?.detail?.packageName === listed.item.name ? repository : undefined;
    if (!matches.has(listed) && !(proved && matches.has(proved))) return [];
    if (proved) paired.add(proved);
    return [npmEntry(listed, proved, squawkVersion)];
  });
  const githubEntries = matched.repositories.filter(repository => !paired.has(repository)).map(repository => githubEntry(repository, squawkVersion));
  return [...npmEntries, ...githubEntries];
}

/** The matches by key, then the saved results that are no match. */
function union<T>(matched: readonly T[], saved: readonly T[], key: (listed: T) => string): Map<string, T> {
  const all = new Map(matched.map(listed => [key(listed), listed]));
  for (const listed of saved) if (!all.has(key(listed))) all.set(key(listed), listed);
  return all;
}

function npmEntry({ item, detail }: ListedPackage, repository: ListedRepository | undefined, squawkVersion: string): PluginMarketplaceEntry {
  const format = detail ? 'npm' : 'unchecked';
  const range = compatibility(detail?.squawkEngine ?? null, squawkVersion);
  return {
    id: `npm:${item.name}`,
    name: item.name,
    description: item.description,
    version: item.version,
    tier: npmTier(item.name),
    format,
    ...range,
    deprecated: detail?.deprecated ?? null,
    npm: { name: item.name, url: `https://www.npmjs.com/package/${item.name}`, integrity: detail?.integrity ?? null },
    github: repository ? githubLink(repository.item) : null,
    ...(installs(format, range.compatible) ? install(item.name, item.name) : NO_INSTALL),
  };
}

function githubEntry({ item, detail }: ListedRepository, squawkVersion: string): PluginMarketplaceEntry {
  const format = githubFormat(detail);
  const range = compatibility(detail?.squawkEngine ?? null, squawkVersion);
  return {
    id: `github:${item.fullName}`,
    name: item.fullName,
    description: item.description,
    version: detail?.version ?? null,
    tier: githubTier(item),
    format,
    ...range,
    deprecated: null,
    npm: null,
    github: githubLink(item),
    ...(installs(format, range.compatible) ? install(githubUrl(item), detail?.packageName ?? null) : NO_INSTALL),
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

const NO_INSTALL = { installSource: null, installCommand: null };

/** Whether the installer accepts the entry, as far as its details say. A review decides on an unchecked one. */
function installs(format: PluginMarketplaceFormat, compatible: boolean): boolean {
  return format === 'unchecked' || (format !== 'source-only' && compatible);
}

/** `packageName` gives the plugin its id; null while it is unknown. */
function install(source: string, packageName: string | null) {
  const named = packageName !== null && defaultPluginId(packageName) === undefined ? ` --name ${chosenPluginId(packageName)}` : '';
  return { installSource: source, installCommand: `${productIdentity().command} plugins install ${source}${named}` };
}

/** A valid id for a package whose own name gives none: it starts with no letter, is over 80 characters or holds `~`. */
function chosenPluginId(packageName: string): string {
  const id = packageName.slice(packageName.indexOf('/') + 1).replaceAll('~', '-');
  return (/^[a-z]/.test(id) ? id : `plugin-${id}`).slice(0, 80);
}
