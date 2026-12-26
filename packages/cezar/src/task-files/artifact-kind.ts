/**
 * Published artifacts: the first task file kind (spec 2026-11-30-task-file-store-and-bundled-webhooks-reports,
 * Decision 1). Supplies the artifact limits, record schema, HTML title extraction, and typed helpers
 * over the core task-file store.
 */
import { publishedArtifactSchema, type PublishedArtifact } from '@open-mercato/cezar-contract/artifacts';
import type { TaskFileKind, TaskFileLimits } from './kind.ts';
import {
  checkTaskFileContentForIndex,
  listTaskFiles,
  publishTaskFile,
  readTaskFile,
  readTaskFileRecord,
  readTaskFileRecordForIndex,
  readTaskFileStatus,
  scanTaskFilesForIndex,
  taskFileContentPath,
  taskFileDirectory,
  taskFileDirectoryInRunsRoot,
  taskFileRunsRoot,
  type TaskFileIndexResult,
  type TaskFileReadStatus,
} from './store.ts';

export const ARTIFACT_LIMITS: TaskFileLimits = {
  maxFileBytes: 10 * 1024 * 1024,
  maxFiles: 64,
  maxRunBytes: 64 * 1024 * 1024,
};

const TITLE_PREFIX_BYTES = 64 * 1024;
const TITLE_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', AMP: '&', LT: '<', GT: '>', QUOT: '"' };

// HTML numeric-reference replacements; the five unmapped C1 controls stay controls.
const TITLE_NUMERIC: Record<number, number> = {
  128: 0x20ac, 130: 0x201a, 131: 0x192, 132: 0x201e, 133: 0x2026, 134: 0x2020, 135: 0x2021,
  136: 0x2c6, 137: 0x2030, 138: 0x160, 139: 0x2039, 140: 0x152, 142: 0x17d,
  145: 0x2018, 146: 0x2019, 147: 0x201c, 148: 0x201d, 149: 0x2022, 150: 0x2013, 151: 0x2014,
  152: 0x2dc, 153: 0x2122, 154: 0x161, 155: 0x203a, 156: 0x153, 158: 0x17e, 159: 0x178,
};

/** Read display text only. RCDATA markup stays literal; nothing is loaded or executed. */
export function artifactTitle(name: string, bytes: Buffer): string | undefined {
  if (!/\.html?$/i.test(name)) return undefined;
  const html = bytes.subarray(0, TITLE_PREFIX_BYTES).toString('utf8');
  // Consume whole quoted attributes before interpreting another tag, including in templates.
  const tail = String.raw`(?:[^"'>]|"[^"]*"|'[^']*')*>`;
  const incomplete = String.raw`<[a-z/](?:[^"'>]|"[^"]*(?:"|$)|'[^']*(?:'|$))*$`;
  const tags = new RegExp(String.raw`<!--(?:>|->|[\s\S]*?(?:--!?>|$))|<![^>]*(?:>|$)|<\?[^>]*(?:>|$)|<\/[^a-z>][^>]*(?:>|$)|<\/>|<(\/?)([a-z][^\s/>]*)(?=[\s/>])${tail}|(${incomplete})`, 'gi');
  let templateDepth = 0;
  let foreignDepth = 0;
  for (let tag = tags.exec(html); tag; tag = tags.exec(html)) {
    const kind = tag[2]?.toLowerCase();
    if (tag[3]) return undefined;
    if (!kind) continue;
    const closing = tag[1] === '/';
    if (/^(?:svg|math)$/.test(kind)) {
      if (closing) foreignDepth = Math.max(0, foreignDepth - 1);
      else if (!tag[0].endsWith('/>')) foreignDepth++;
      continue;
    }
    if (kind === 'template') {
      templateDepth = closing ? Math.max(0, templateDepth - 1) : templateDepth + 1;
      continue;
    }
    if (closing) continue;
    if (kind === 'plaintext') return undefined;
    if (kind === 'title' && templateDepth + foreignDepth === 0) {
      const end = new RegExp(String.raw`<\/title(?=[\s/>])${tail}`, 'gi');
      end.lastIndex = tags.lastIndex;
      const close = end.exec(html);
      if (!close) return undefined;
      const title = html.slice(tags.lastIndex, close.index).replace(/&(#(?:x[\da-f]+|\d+)|amp|lt|gt|quot|apos|nbsp);/gi, (entity, code: string) => {
        if (!code.startsWith('#')) return TITLE_ENTITIES[code] ?? entity;
        const numeric = code[1]?.toLowerCase() === 'x' ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
        const value = TITLE_NUMERIC[numeric] ?? numeric;
        return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff) ? String.fromCodePoint(value) : '\uFFFD';
      }).replace(/[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
      return title || undefined;
    }
    // Skip raw text even in a template: its literal closing tags cannot end the template.
    if (/^(?:script|style|textarea|xmp|noscript|iframe|noembed|noframes|title)$/.test(kind)) {
      const end = new RegExp(String.raw`<\/${kind}(?=[\s/>])${tail}`, 'gi');
      end.lastIndex = tags.lastIndex;
      if (!end.exec(html)) return undefined;
      tags.lastIndex = end.lastIndex;
    }
  }
  return undefined;
}

export interface PublishArtifactOptions {
  readonly key?: string | undefined;
}

export const artifactKind: TaskFileKind<PublishedArtifact, PublishArtifactOptions | undefined> = {
  id: 'artifact',
  folderSuffix: 'artifacts',
  limits: ARTIFACT_LIMITS,
  recordSchema: publishedArtifactSchema,
  buildRecord: ({ id, runId, name, sourcePath, createdAt, size, sha256 }, options) =>
    publishedArtifactSchema.parse({
      id, runId, name, ...(options?.key !== undefined ? { key: options.key } : {}), sourcePath, createdAt, size, sha256,
    }),
  metadataPrefixBytes: (record) => (/\.html?$/i.test(record.name) ? TITLE_PREFIX_BYTES : 0),
  computeOnRead: (record, bytes) => ({ ...record, title: artifactTitle(record.name, bytes) }),
};

export const artifactRunsRoot = taskFileRunsRoot;

export function artifactDirectoryInRunsRoot(runsRoot: string, runId: string): string {
  return taskFileDirectoryInRunsRoot(artifactKind, runsRoot, runId);
}

export function artifactDirectory(runsDataDir: string, runId: string): string {
  return taskFileDirectory(artifactKind, runsDataDir, runId);
}

export const artifactContentPath = taskFileContentPath;

export function publishArtifact(
  directory: string,
  runId: string,
  source: string,
  options?: PublishArtifactOptions,
): Promise<PublishedArtifact> {
  return publishTaskFile(artifactKind, directory, runId, source, options);
}

export function readArtifact(directory: string, runId: string, id: string): Promise<{ metadata: PublishedArtifact; bytes: Buffer } | null> {
  return readTaskFile(artifactKind, directory, runId, id);
}

export function readArtifactStatus(
  directory: string,
  runId: string,
  id: string,
): Promise<TaskFileReadStatus<PublishedArtifact>> {
  return readTaskFileStatus(artifactKind, directory, runId, id);
}

export function readArtifactMetadata(directory: string, runId: string, id: string): Promise<PublishedArtifact | null> {
  return readTaskFileRecord(artifactKind, directory, runId, id);
}

export async function readArtifactMetadataForIndex(directory: string, runId: string, id: string): Promise<
  { state: 'read'; artifact: PublishedArtifact } | { state: 'missing' } | { state: 'indeterminate'; error: unknown }
> {
  const result = await readTaskFileRecordForIndex(artifactKind, directory, runId, id);
  return result.state === 'read' ? { state: 'read', artifact: result.value } : result;
}

export async function scanArtifactsForIndex(directory: string, runId: string): Promise<
  TaskFileIndexResult<{ artifacts: PublishedArtifact[]; indeterminate: string[] }>
> {
  const result = await scanTaskFilesForIndex(artifactKind, directory, runId);
  if (result.state !== 'read') return result;
  return { state: 'read', value: { artifacts: result.value.records, indeterminate: result.value.indeterminate } };
}

export function checkArtifactContentForIndex(directory: string, runId: string, id: string, size: number): Promise<TaskFileIndexResult<boolean>> {
  return checkTaskFileContentForIndex(artifactKind, directory, runId, id, size);
}

export function listArtifacts(directory: string, runId: string): Promise<PublishedArtifact[]> {
  return listTaskFiles(artifactKind, directory, runId, 'reuse-prefix');
}
