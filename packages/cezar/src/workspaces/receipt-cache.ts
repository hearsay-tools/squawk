import { lstat, readFile } from 'node:fs/promises';
import { z } from 'zod';
import { ownedWorkspaceSchema } from '@open-mercato/cezar-contract/delegation';
import { identityFileStore } from './identity-file-store.ts';
import { posixIdentityFileStore } from './posix-workspace-identity.ts';
import type { Stats } from 'node:fs';
import { dirname } from 'node:path';

/** Only successful reads survive, bounded across repositories. Every caller still stats each file. */
class ReceiptCache<T> {
  private readonly entries = new Map<string, { key: string; value: T }>();
  key(info: Stats): string {
    return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs, info.mode, info.uid].join(':');
  }
  get(path: string, info: Stats): T | undefined {
    const entry = this.entries.get(path);
    if (entry?.key === this.key(info)) return structuredClone(entry.value);
    this.entries.delete(path);
    return undefined;
  }
  set(path: string, info: Stats, value: T): void {
    if (this.entries.size >= 20_000) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(path, { key: this.key(info), value: structuredClone(value) });
  }
  prune(directory: string, paths: ReadonlySet<string>): void {
    for (const path of this.entries.keys()) if (dirname(path) === directory && !paths.has(path)) this.entries.delete(path);
  }
}

export const RECEIPT_CAP = 16_384;
// Identify owned branches by tip and reflog contents, not inode identity.
// Keep file/logFile fields for older strict checkpoint readers.
const fileIdentitySchema = z.object({ dev: z.number(), ino: z.number(), birthtimeMs: z.number() }).strict();
const branchIdentitySchema = z.object({ file: fileIdentitySchema, prefixBytes: z.number().int().min(1).max(4096), prefixHash: z.string().length(64) }).strict();
export const receiptSchema = z.object({
  workspace: ownedWorkspaceSchema,
  gitDir: z.string().min(1),
  branchIdentity: branchIdentitySchema.optional(),
  reclaimedAt: z.iso.datetime().optional(),
  rematerializing: z.literal(true).optional(),
}).strict();
// `forced`: the branch goes at `sha` whatever it holds (hearsay-tools/squawk#911): the destroy that
// wrote it was allowed to discard the work (hearsay-tools/squawk#3553). Without it, every attempt
// proves no work is lost.
export const cleanupSchema = z.object({ workspace: ownedWorkspaceSchema, gitDir: z.string(), sha: ownedWorkspaceSchema.shape.baselineSha,
  logFile: fileIdentitySchema, logHash: z.string().length(64), phase: z.enum(['prepared', 'worktree-removed', 'complete']),
  forced: z.literal(true).optional() }).strict();
export type Cleanup = z.infer<typeof cleanupSchema>;
export type Receipt = z.infer<typeof receiptSchema>;

type Evidence = { workspace: Receipt['workspace']; phase?: unknown; reclaimedAt?: unknown };
type Entry = { checked: boolean; value: Evidence };
export const receiptCache = new ReceiptCache<Entry>();

/** Protection also accepts older evidence with only a workspace. Never promote it, or a
 * plain read without identity checks, to an authoritative receipt. */
function parseEvidence(path: string, raw: unknown, checked: boolean): Entry {
  if (checked) {
    const schema = path.endsWith('.cleanup.json') ? cleanupSchema : receiptSchema;
    const result = schema.safeParse(raw);
    if (result.success) return { checked: true, value: result.data };
  }
  const record = raw as Record<string, unknown>;
  return { checked: false, value: { workspace: ownedWorkspaceSchema.parse(record.workspace),
    phase: record.phase, reclaimedAt: record.reclaimedAt } };
}

/** Each caller still checks its directory. Only a POSIX identity read can satisfy both
 * consumers: a Windows ACL may change without changing any stat field. */
export async function cachedRecord(path: string, protectionOnly = false): Promise<Evidence> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > RECEIPT_CAP) throw new Error('Unsafe receipt');
  const privatePosix = process.platform !== 'win32' && identityFileStore() === posixIdentityFileStore && (info.mode & 0o077) === 0;
  const cached = receiptCache.get(path, info);
  if (cached && (protectionOnly || (privatePosix && cached.checked))) return cached.value;
  const checked = privatePosix || !protectionOnly;
  const text = checked ? await identityFileStore().read(path, RECEIPT_CAP, true) : await readFile(path, 'utf8');
  const entry = parseEvidence(path, JSON.parse(text), checked);
  if (!entry.checked && !protectionOnly) throw new Error('Invalid receipt');
  if ((privatePosix || !checked) && receiptCache.key(info) === receiptCache.key(await lstat(path))) {
    receiptCache.set(path, info, entry);
  }
  return entry.value;
}
