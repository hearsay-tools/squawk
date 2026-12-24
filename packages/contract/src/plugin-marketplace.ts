import { z } from 'zod';
import { queryValue } from './query-requests.ts';

/** The plugin marketplace list (spec 2026-12-25-plugin-marketplace § HTTP routes, ADR 0092). */

export const MARKETPLACE_QUERY_MAX = 100;

/** `?q=` over the limit gets a 400; the page keeps its field at the same limit. */
export const pluginMarketplaceQuerySchema = z.object({
  q: queryValue.refine(q => q === undefined || q.length <= MARKETPLACE_QUERY_MAX, `at most ${MARKETPLACE_QUERY_MAX} characters`),
  refresh: queryValue,
});

/** Who made a listed plugin, read from the npm name or the GitHub API only. */
export const pluginMarketplaceTierSchema = z.enum(['official', 'third-party']);

/**
 * How a listed plugin installs. `source-only` has no built files to install. `unchecked` is an
 * entry whose detail read has not succeeded: its version range is unknown, and a review decides.
 */
export const pluginMarketplaceFormatSchema = z.enum(['npm', 'prebuilt', 'source-only', 'unchecked']);

export const pluginMarketplaceEntrySchema = z.strictObject({
  /** `npm:<name>` or `github:<full name>`: unique in one answer. */
  id: z.string(),
  /** The npm package name, or the GitHub full name of a repository with no npm package. */
  name: z.string(),
  /** Plain text of the author, cleaned and cut. */
  description: z.string().nullable(),
  version: z.string().nullable(),
  tier: pluginMarketplaceTierSchema,
  format: pluginMarketplaceFormatSchema,
  /** Whether `squawkEngine` accepts the running version. False when the range is missing or unknown. */
  compatible: z.boolean(),
  squawkEngine: z.string().nullable(),
  /** The author's deprecation text on npm, cleaned and cut. */
  deprecated: z.string().nullable(),
  npm: z.strictObject({ name: z.string(), url: z.string(), integrity: z.string().nullable() }).nullable(),
  /** On an npm entry, only a repository whose own `package.json` names the package. */
  github: z.strictObject({ fullName: z.string(), url: z.string(), stars: z.int().nonnegative() }).nullable(),
  /** The source argument of `hsq plugins install`; null when nothing can be installed. */
  installSource: z.string().nullable(),
  installCommand: z.string().nullable(),
});

export const pluginMarketplaceSourceSchema = z.strictObject({
  /** `stale`: the saved answer is old, or no answer arrived yet. */
  state: z.enum(['ok', 'stale', 'rate-limited', 'offline']),
  /** When the answer was read; null when there is none. */
  syncedAt: z.iso.datetime().nullable(),
  refreshing: z.boolean(),
  /** The next automatic try of a source that is offline or rate-limited. */
  retryAt: z.iso.datetime().nullable(),
});

export const pluginMarketplaceResponseSchema = z.strictObject({
  entries: z.array(pluginMarketplaceEntrySchema),
  sources: z.strictObject({ npm: pluginMarketplaceSourceSchema, github: pluginMarketplaceSourceSchema }),
});

export type PluginMarketplaceTier = z.infer<typeof pluginMarketplaceTierSchema>;
export type PluginMarketplaceFormat = z.infer<typeof pluginMarketplaceFormatSchema>;
export type PluginMarketplaceEntry = z.infer<typeof pluginMarketplaceEntrySchema>;
export type PluginMarketplaceSource = z.infer<typeof pluginMarketplaceSourceSchema>;
export type PluginMarketplaceResponse = z.infer<typeof pluginMarketplaceResponseSchema>;
