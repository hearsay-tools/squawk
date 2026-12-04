import { z } from 'zod';

const pathSchema = z.string().min(1).max(8192).refine(value => !value.includes('\0'), 'Path contains NUL');
export const ARTIFACT_KEY_MAX = 200;
export const artifactKeySchema = z
  .string()
  .min(1, 'Artifact key must not be empty')
  .max(ARTIFACT_KEY_MAX, `Artifact key must be at most ${ARTIFACT_KEY_MAX} characters`)
  .refine(value => value.trim() === value, 'Artifact key must not have leading or trailing whitespace')
  .refine(value => !/[\u0000-\u001f\u007f]/.test(value), 'Artifact key contains control characters');

export const publishedArtifactSchema = z.object({
  id: z.uuid(),
  runId: z.uuid(),
  name: z.string().min(1).max(255),
  title: z.string().max(200).optional(),
  key: artifactKeySchema.optional(),
  sourcePath: pathSchema.refine(value => /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(value), 'Expected an absolute source path'),
  createdAt: z.iso.datetime(),
  size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type PublishedArtifact = z.infer<typeof publishedArtifactSchema>;

/** Canonical within-task grouping key: explicit `--key` wins over resolved `sourcePath`, namespaced so they never collide. */
export function artifactGroupKey(artifact: Pick<PublishedArtifact, 'sourcePath' | 'key'>): string {
  return artifact.key !== undefined ? `key:${artifact.key}` : `path:${artifact.sourcePath}`;
}

/** Deterministic oldest-to-newest version order for snapshots in one task. */
export function compareArtifactVersions(
  a: Pick<PublishedArtifact, 'createdAt' | 'id'>,
  b: Pick<PublishedArtifact, 'createdAt' | 'id'>,
): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

export interface ArtifactGroup<T extends Pick<PublishedArtifact, 'id' | 'sourcePath' | 'createdAt' | 'key'> = PublishedArtifact> {
  readonly groupKey: string;
  /** Newest version in this group (last element of `versions`). */
  readonly latest: T;
  /** All versions in this group, ordered oldest (`v1`) to newest (`vN`). */
  readonly versions: readonly T[];
}

/** Group task artifacts by `artifactGroupKey`, versions oldest-to-newest, groups newest-latest-first. */
export function groupArtifacts<T extends Pick<PublishedArtifact, 'id' | 'sourcePath' | 'createdAt' | 'key'>>(
  artifacts: readonly T[],
): ArtifactGroup<T>[] {
  const byKey = new Map<string, T[]>();
  for (const artifact of artifacts) {
    const groupKey = artifactGroupKey(artifact);
    const list = byKey.get(groupKey);
    if (list) list.push(artifact);
    else byKey.set(groupKey, [artifact]);
  }
  const groups: ArtifactGroup<T>[] = [];
  for (const [groupKey, list] of byKey) {
    const versions = list.slice().sort(compareArtifactVersions);
    groups.push({ groupKey, latest: versions[versions.length - 1]!, versions });
  }
  groups.sort((a, b) => compareArtifactVersions(b.latest, a.latest));
  return groups;
}

export const filePreviewDataSchema = z.object({
  type: z.literal('file'),
  path: pathSchema,
  size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  binary: z.boolean(),
  tooLarge: z.boolean(),
  content: z.string().optional(),
  source: z.enum(['worktree', 'project', 'artifact']),
  artifact: publishedArtifactSchema.optional(),
}).strict();
export type FilePreviewData = z.infer<typeof filePreviewDataSchema>;
export const fileLinkResultSchema = z.union([
  filePreviewDataSchema,
  z.object({
    type: z.enum(['unavailable', 'unpublished']),
    path: pathSchema,
    reason: z.string().min(1).max(4096),
  }).strict(),
]);
export type FileLinkResult = z.infer<typeof fileLinkResultSchema>;
export const artifactMetadataResponseSchema = z.object({ artifact: publishedArtifactSchema }).strict();
export type ArtifactMetadataResponse = z.infer<typeof artifactMetadataResponseSchema>;
export const artifactListSchema = z.object({ artifacts: z.array(publishedArtifactSchema).max(64) }).strict();
export const fileLinkQuerySchema = z.object({ path: pathSchema, raw: z.literal('1').optional() }).strict();
// Project mounts also carry projectId, validated by the outer project middleware.
export const artifactParamsSchema = z.object({ id: z.uuid(), artifactId: z.uuid() });
