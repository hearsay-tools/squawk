import type { z } from 'zod';
import { parseSemVer } from '../../plugin/semver.ts';
import { SourceError, type SourceReply } from './source-client.ts';

/** What the npm and the GitHub reader share (spec 2026-12-25-plugin-marketplace § Discovery). */

/** The npm keyword and the GitHub topic of a plugin. */
export const PLUGIN_KEYWORD = 'squawk-plugin';
export const MAX_SEARCH_BYTES = 1024 * 1024;
export const MAX_MANIFEST_BYTES = 256 * 1024;

/** The search text of a cleaned query: `<qualifier>:squawk-plugin <query>`. */
export function searchText(qualifier: string, query: string): string {
  return `${qualifier}:${PLUGIN_KEYWORD} ${query}`.trim();
}

/** Whether the installer accepts `version` as the version of a plugin. */
export function isPluginVersion(version: unknown): version is string {
  return typeof version === 'string' && version.trim() === version && parseSemVer(version) !== undefined;
}

/** The body of a 200 reply in the expected shape. Any other reply is no usable answer. */
export function jsonReply<T>(reply: SourceReply, schema: z.ZodType<T>): T {
  if (reply.status !== 200) throw new SourceError(`the source answered ${reply.status}`);
  let body: unknown;
  try {
    body = JSON.parse(reply.body);
  } catch (error) {
    throw new SourceError('the reply is not JSON', { cause: error });
  }
  const result = schema.safeParse(body);
  if (!result.success) throw new SourceError('the reply has another shape', { cause: result.error });
  return result.data;
}
