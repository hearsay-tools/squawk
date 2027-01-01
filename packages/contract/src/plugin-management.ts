import { z } from 'zod';
import { pluginMarketplaceTierSchema } from './plugin-marketplace.ts';

/** Review, install, update and remove plugins (spec 2026-12-25-plugin-marketplace § HTTP routes, ADR 0092). */

export const pluginIdSchema = z.string().regex(/^[a-z][a-z0-9._-]{0,79}$/, 'use a lowercase letter, then up to 79 of a-z, 0-9, ".", "_" and "-"');
/** The SHA-256 tree digest of a package, which binds a change to its review. */
export const pluginDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/, 'use sha256: and 64 lowercase hex characters');

/** A source that the cockpit accepts, in its parts. */
export type PluginInstallSource =
  | { readonly kind: 'npm'; readonly name: string }
  | { readonly kind: 'github'; readonly fullName: string; readonly ref: string | null };

const NPM_SPEC = /^((?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*)(?:@([A-Za-z0-9_+*^~<>=|][A-Za-z0-9._+*^~<>=|-]*))?$/;
/** npm reads a name or version with this ending as a file on the host. The open `.` before `gz` is npm's own. */
const ARCHIVE_ENDING = /\.(?:tgz|tar.gz|tar)$/i;
const MAX_NPM_NAME = 214;
const GITHUB_URL = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9_-]*\/[A-Za-z0-9._-]+)(?:#([A-Za-z0-9_][A-Za-z0-9._/-]*))?$/;
const MAX_SOURCE = 500;

/**
 * Read a source as the cockpit accepts it: an npm package name with an optional version, range or
 * tag, or `https://github.com/<owner>/<repo>[#ref]`. Null for everything else. It is stricter than
 * the command line, so no accepted text is an option, a host path or another host.
 */
export function parsePluginInstallSource(text: string): PluginInstallSource | null {
  if (text.length > MAX_SOURCE) return null;
  const github = GITHUB_URL.exec(text);
  if (github) return githubSource(github[1]!, github[2] ?? null);
  const npm = NPM_SPEC.exec(text);
  const name = npm?.[1];
  if (name === undefined || name.length > MAX_NPM_NAME || /^[~-]/.test(name)) return null;
  return [name, npm![2] ?? ''].some(part => ARCHIVE_ENDING.test(part)) ? null : { kind: 'npm', name };
}

function githubSource(path: string, ref: string | null): PluginInstallSource | null {
  const fullName = path.replace(/\.git$/i, '');
  const repository = fullName.slice(fullName.indexOf('/') + 1);
  if (['', '.', '..'].includes(repository) || (ref !== null && !hasPlainParts(ref))) return null;
  return { kind: 'github', fullName, ref };
}

/** Whether each part of a git ref is a name: no empty, `.` or `..` part, and no `..` inside one. */
function hasPlainParts(ref: string): boolean {
  return !ref.includes('..') && ref.split('/').every(part => part !== '' && part !== '.');
}

export const pluginInstallSourceSchema = z.string().refine(
  text => parsePluginInstallSource(text) !== null,
  'use an npm package name or https://github.com/<owner>/<repo>. Install another source with `hsq plugins install` on the host',
);

/** The full installed entry, not the digest of the proposed package. Optional for Settings. */
const expectEntry = pluginDigestSchema.optional();
const chosenId = pluginIdSchema.optional();
export const pluginOperationRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('review-install'), source: pluginInstallSourceSchema, name: chosenId }),
  z.strictObject({ action: z.literal('review-update'), id: pluginIdSchema, expectEntry }),
  z.strictObject({ action: z.literal('install'), source: pluginInstallSourceSchema, name: chosenId, expectDigest: pluginDigestSchema }),
  z.strictObject({ action: z.literal('update'), id: pluginIdSchema, expectEntry, expectDigest: pluginDigestSchema }),
  z.strictObject({ action: z.literal('remove'), id: pluginIdSchema, expectEntry }),
]);

/** Where a package came from. A host path and the address of another git host go to a local cockpit only. */
export const pluginSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('npm'), spec: z.string(), packageName: z.string(), integrity: z.string() }),
  z.strictObject({ kind: z.literal('git'), url: z.string().nullable(), ref: z.string().nullable(), commit: z.string() }),
  z.strictObject({ kind: z.literal('folder'), path: z.string().optional() }),
  z.strictObject({ kind: z.literal('tarball'), path: z.string().optional() }),
]);

/** What a review shows. An install or update that sends its `digest` accepts only these files. */
export const pluginReviewSchema = z.strictObject({
  id: pluginIdSchema,
  packageName: z.string(),
  version: z.string(),
  /** The declared `engines.squawk` range, which accepts the Squawk on the host. */
  squawkEngine: z.string(),
  tier: pluginMarketplaceTierSchema,
  /** Why a package with an official name is `third-party`: the public source gave another package, or did not answer. */
  officialProof: z.enum(['failed', 'unavailable']).nullable(),
  source: pluginSourceSchema,
  digest: pluginDigestSchema,
  /** The installed version, only for an update. */
  previous: z.strictObject({ version: z.string(), digest: z.string().nullable() }).nullable(),
  /** Whether the update would change nothing. */
  unchanged: z.boolean(),
});

export const pluginOperationResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('review'), review: pluginReviewSchema }),
  z.strictObject({ kind: z.literal('installed'), id: z.string(), version: z.string(), digest: z.string() }),
  z.strictObject({ kind: z.literal('updated'), id: z.string(), previousVersion: z.string(), version: z.string(), digest: z.string() }),
  z.strictObject({ kind: z.literal('unchanged'), id: z.string(), version: z.string() }),
  z.strictObject({ kind: z.literal('removed'), id: z.string() }),
]);

/** The codes of `hsq plugins … --json`, and `timeout` for a command that the server stopped. */
export const pluginOperationErrorCodeSchema = z.enum([
  'usage', 'task-context', 'legacy-home', 'source-invalid', 'fetch-failed', 'package-refused', 'engine-mismatch', 'id-required', 'id-taken',
  'not-installed', 'digest-mismatch', 'trust-required', 'declined', 'locked', 'manifest-invalid', 'release-in-use', 'failed', 'timeout',
]);

const operationFields = { id: z.uuid(), request: pluginOperationRequestSchema, startedAt: z.iso.datetime() };
/** The current or last operation of the server. After `failed`, a change can still be complete: read the installed list. */
export const pluginOperationSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('running'), ...operationFields }),
  z.strictObject({ state: z.literal('succeeded'), ...operationFields, endedAt: z.iso.datetime(), result: pluginOperationResultSchema }),
  z.strictObject({
    state: z.literal('failed'), ...operationFields, endedAt: z.iso.datetime(),
    error: z.strictObject({
      code: pluginOperationErrorCodeSchema,
      /** The fixed text of the code. */
      text: z.string(),
      /** The message of the command, which can name host paths. A local cockpit only. */
      message: z.string().optional(),
    }),
  }),
]);

/** What this server runs, compared with `plugins.json`. A `pending-*` state ends with a restart. */
export const pluginInstalledStateSchema = z.enum(['active', 'pending-install', 'pending-update', 'pending-remove', 'skipped']);

export const installedPluginSchema = z.strictObject({
  /** Present only when the manifest names this plugin. */
  entryRevision: pluginDigestSchema.optional(),
  /** Unique together with `origin`. */
  id: z.string(),
  origin: z.enum(['bundled', 'installed', 'manual']),
  /** From the recorded source, with no new proof. Null when `plugins.json` does not name the plugin. */
  tier: z.enum([...pluginMarketplaceTierSchema.options, 'bundled', 'local']).nullable(),
  packageName: z.string().nullable(),
  /** The version in `plugins.json`, else the loaded one. */
  version: z.string().nullable(),
  /** The version that this server runs. */
  loadedVersion: z.string().nullable(),
  source: pluginSourceSchema.nullable(),
  state: pluginInstalledStateSchema,
  /** The fixed text of the reason, only for `skipped`. */
  skipReason: z.string().nullable(),
  /** The changes that the cockpit can ask for. */
  actions: z.array(z.enum(['update', 'remove'])),
});

export const pluginsInstalledResponseSchema = z.strictObject({
  plugins: z.array(installedPluginSchema),
  /** Set when `plugins.json` is damaged. No change is possible then. */
  manifestError: z.string().optional(),
});

export type PluginOperationRequest = z.infer<typeof pluginOperationRequestSchema>;
export type PluginSource = z.infer<typeof pluginSourceSchema>;
export type PluginReview = z.infer<typeof pluginReviewSchema>;
export type PluginOperationResult = z.infer<typeof pluginOperationResultSchema>;
export type PluginOperationErrorCode = z.infer<typeof pluginOperationErrorCodeSchema>;
export type PluginOperation = z.infer<typeof pluginOperationSchema>;
export type PluginInstalledState = z.infer<typeof pluginInstalledStateSchema>;
export type InstalledPlugin = z.infer<typeof installedPluginSchema>;
export type PluginsInstalledResponse = z.infer<typeof pluginsInstalledResponseSchema>;

/** A direct peer proves its hosted listener and installation, not the tunnel's local address. */
export const packagePeerSchema = z.strictObject({ installId: z.uuid(), version: z.string().min(1), port: z.int().positive().max(65535) });
export const packageTargetSchema = z.strictObject({ generation: z.uuid(), settingsAdmin: z.boolean(), port: packagePeerSchema.shape.port });
export const packageRequestSchema = pluginOperationRequestSchema.refine(request => !('id' in request) || 'expectEntry' in request && request.expectEntry !== undefined,
  'Check the installed package again.');
/** Old servers reject the envelope instead of executing an unbound operation. */
export const pluginStartSchema = z.union([pluginOperationRequestSchema, z.strictObject({
  generation: z.uuid(), request: packageRequestSchema, peer: packagePeerSchema.optional(),
})]);
