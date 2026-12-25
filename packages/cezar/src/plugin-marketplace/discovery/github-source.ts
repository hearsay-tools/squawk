import { z } from 'zod';
import { isPackageName, normalizePluginEntry, PACKAGE_FALLBACK_ENTRIES, readSquawkEngine } from '../../plugin/manifest.ts';
import { cleanAuthorText } from './author-text.ts';
import { isGithubFullName } from './provenance.ts';
import { isPluginVersion, jsonReply, MAX_MANIFEST_BYTES, MAX_SEARCH_BYTES, PLUGIN_KEYWORD, searchText } from './registry-reply.ts';
import { SourceError, type SourceClient } from './source-client.ts';
import type { MarketplaceSource } from './source-reader.ts';

/**
 * Plugins in GitHub repositories (spec 2026-12-25-plugin-marketplace § Discovery), read without a
 * login. A repository installs from its default branch, so its files there decide the format.
 */

const githubItemSchema = z.object({
  fullName: z.string(), fork: z.boolean(), defaultBranch: z.string(), pushedAt: z.string(),
  stars: z.int().nonnegative(), description: z.string().nullable(),
});
export type GithubItem = z.infer<typeof githubItemSchema>;

const githubDetailSchema = z.object({
  /** The fields of the repository's `package.json`, each null when missing or invalid. */
  packageName: z.string().nullable(),
  version: z.string().nullable(),
  squawkEngine: z.string().nullable(),
  /** The manifest is valid and its entry file exists. */
  prebuilt: z.boolean(),
});
export type GithubDetail = z.infer<typeof githubDetailSchema>;

const NO_MANIFEST: GithubDetail = { packageName: null, version: null, squawkEngine: null, prebuilt: false };

const searchReplySchema = z.object({ items: z.array(z.unknown()) });
const searchRepositorySchema = z.object({
  full_name: z.string().refine(isGithubFullName), fork: z.boolean(), archived: z.literal(false),
  topics: z.array(z.unknown()).refine(topics => topics.includes(PLUGIN_KEYWORD)),
  default_branch: z.string().min(1), pushed_at: z.string().min(1), stargazers_count: z.int().nonnegative(),
  description: z.unknown().optional(),
});

export function githubSource(api: string, raw: string): MarketplaceSource<GithubItem, GithubDetail> {
  const fileUrl = ({ fullName, defaultBranch }: GithubItem, file: string): string =>
    `${raw}/${fullName}/${urlPath(defaultBranch)}/${urlPath(file)}`;

  /** Whether one of `entries` is in the repository. */
  const hasEntry = async (client: SourceClient, item: GithubItem, entries: readonly string[]): Promise<boolean> => {
    for (const entry of entries) {
      const { status } = await client.request(fileUrl(item, entry), { method: 'HEAD', maxBytes: 0 });
      if (status === 200) return true;
      if (status !== 404) throw new SourceError(`the source answered ${status}`);
    }
    return false;
  };

  return {
    id: 'github',
    items: z.array(githubItemSchema),
    detail: githubDetailSchema,
    detailKey: ({ fullName, defaultBranch, pushedAt }) => `${fullName}@${defaultBranch}@${pushedAt}`,
    async search(client, query) {
      const parameters = new URLSearchParams({ q: searchText('topic', query), per_page: '100' });
      const reply = await client.request(`${api}/search/repositories?${parameters}`, {
        maxBytes: MAX_SEARCH_BYTES, first: true, headers: { accept: 'application/vnd.github+json' },
      });
      return jsonReply(reply, searchReplySchema).items.flatMap(found => {
        const listed = searchRepositorySchema.safeParse(found);
        if (!listed.success) return [];
        const repository = listed.data;
        return [{
          fullName: repository.full_name, fork: repository.fork, defaultBranch: repository.default_branch,
          pushedAt: repository.pushed_at, stars: repository.stargazers_count,
          description: cleanAuthorText(repository.description),
        }];
      });
    },
    async readDetail(client, item, savedEtag) {
      const reply = await client.request(fileUrl(item, 'package.json'), {
        maxBytes: MAX_MANIFEST_BYTES, ...(savedEtag === null ? {} : { headers: { 'if-none-match': savedEtag } }),
      });
      if (reply.status === 304 && savedEtag !== null) return 'unchanged';
      if (reply.status === 404) return { detail: NO_MANIFEST, etag: null };
      if (reply.status !== 200) throw new SourceError(`the source answered ${reply.status}`);
      const { entries, ...manifest } = readManifest(reply.body);
      const valid = manifest.packageName !== null && manifest.version !== null;
      return { detail: { ...manifest, prebuilt: valid && await hasEntry(client, item, entries) }, etag: reply.etag };
    },
  };
}

function urlPath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

function readManifest(text: string): Omit<GithubDetail, 'prebuilt'> & { entries: readonly string[] } {
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    manifest = undefined;
  }
  const { name, version } = isObject(manifest) ? manifest : {};
  const engine = readSquawkEngine(manifest);
  return {
    packageName: isPackageName(name) ? name : null,
    version: isPluginVersion(version) ? version : null,
    squawkEngine: engine.ok ? engine.range : null,
    entries: isObject(manifest) ? pluginEntryCandidates(manifest) : [],
  };
}

/**
 * The entry files the installer would accept, in its order (`resolvePluginEntry` in
 * `plugin/manifest.ts`, which reads a folder on disk): the declared one alone, or the fallbacks.
 * Empty when the declared entry is not a `.mjs` or `.js` file inside the package.
 */
export function pluginEntryCandidates(manifest: Json): readonly string[] {
  const squawk = isObject(manifest.squawk) ? manifest.squawk : undefined;
  const declared = squawk?.entry ?? exportsEntry(manifest.exports) ?? manifest.main;
  if (declared === undefined) return PACKAGE_FALLBACK_ENTRIES;
  const entry = normalizePluginEntry(declared);
  return entry === undefined ? [] : [entry];
}

function exportsEntry(exportsField: unknown): unknown {
  const dot = isObject(exportsField) && '.' in exportsField ? exportsField['.'] : exportsField;
  if (isObject(dot)) return dot.import ?? dot.default;
  return typeof dot === 'string' ? dot : undefined;
}
