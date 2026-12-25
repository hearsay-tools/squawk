import { z } from 'zod';
import { isPackageName, readSquawkEngine } from '../../plugin/manifest.ts';
import { cleanAuthorText } from './author-text.ts';
import { isPluginVersion, jsonReply, MAX_MANIFEST_BYTES, MAX_SEARCH_BYTES, PLUGIN_KEYWORD, searchText } from './registry-reply.ts';
import { claimedRepository } from './provenance.ts';
import type { MarketplaceSource } from './source-reader.ts';

/** Plugins on the npm registry (spec 2026-12-25-plugin-marketplace § Discovery). */

const npmItemSchema = z.object({ name: z.string(), version: z.string(), description: z.string().nullable() });
export type NpmItem = z.infer<typeof npmItemSchema>;

const npmDetailSchema = z.object({
  squawkEngine: z.string().nullable(),
  deprecated: z.string().nullable(),
  /** The GitHub repository the manifest claims. */
  repository: z.string().nullable(),
  integrity: z.string().nullable(),
});
export type NpmDetail = z.infer<typeof npmDetailSchema>;

const searchReplySchema = z.object({ objects: z.array(z.object({ package: z.unknown() })) });
const searchPackageSchema = z.object({
  // `hsq plugins install` reads a leading `-` as an option, and a shell expands a leading `~`.
  // The command and npm itself read a name that ends like an archive as a file.
  name: z.string().refine(name => isPackageName(name) && !/^[-~]|\.(?:tgz|tar\.gz)$/.test(name)),
  version: z.string().refine(isPluginVersion),
  keywords: z.array(z.unknown()).refine(keywords => keywords.includes(PLUGIN_KEYWORD)),
  description: z.unknown().optional(),
});
const versionReplySchema = z.object({
  name: z.string(), version: z.string(), engines: z.unknown().optional(), deprecated: z.unknown().optional(), repository: z.unknown().optional(),
  dist: z.object({ integrity: z.string().regex(/^sha\d+-[A-Za-z0-9+/=]+$/) }).optional().catch(undefined),
});

export function npmSource(registry: string): MarketplaceSource<NpmItem, NpmDetail> {
  return {
    id: 'npm',
    items: z.array(npmItemSchema),
    detail: npmDetailSchema,
    detailKey: ({ name, version }) => `${name}@${version}`,
    async search(client, query) {
      const parameters = new URLSearchParams({ text: searchText('keywords', query), size: '100' });
      const reply = await client.request(`${registry}/-/v1/search?${parameters}`, { maxBytes: MAX_SEARCH_BYTES, first: true });
      return jsonReply(reply, searchReplySchema).objects.flatMap(({ package: found }) => {
        const listed = searchPackageSchema.safeParse(found);
        if (!listed.success || !holdsEachWord(listed.data, query)) return [];
        const { name, version, description } = listed.data;
        return [{ name, version, description: cleanAuthorText(description) }];
      });
    },
    async readDetail(client, { name, version }) {
      const reply = await client.request(`${registry}/${name.replace('/', '%2f')}/${encodeURIComponent(version)}`, { maxBytes: MAX_MANIFEST_BYTES });
      const manifest = jsonReply(reply, versionReplySchema.refine(found => found.name === name && found.version === version));
      const engine = readSquawkEngine(manifest);
      return {
        detail: {
          squawkEngine: engine.ok ? engine.range : null,
          deprecated: cleanAuthorText(manifest.deprecated),
          repository: claimedRepository(manifest.repository),
          integrity: manifest.dist?.integrity ?? null,
        },
        etag: null,
      };
    },
  };
}

/** npm only ranks by the words after its `keywords:` qualifier, so a result can hold none of them. */
function holdsEachWord({ name, description, keywords }: z.infer<typeof searchPackageSchema>, query: string): boolean {
  const text = [name, description, ...keywords].filter(value => typeof value === 'string').join('\n').toLowerCase();
  return query.split(' ').every(word => text.includes(word));
}
