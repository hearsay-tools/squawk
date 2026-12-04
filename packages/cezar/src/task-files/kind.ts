/**
 * Task file kinds (spec 2026-11-30-task-file-store-and-bundled-webhooks-reports, Decision 1).
 * A kind supplies the rules for one family of task-owned files (`folderSuffix`, size/count limits,
 * record schema, record builder, and optional read-time computation). The kinds table follows the
 * register -> seal -> read lifecycle of `core/registry.ts` so operations that cover every kind
 * (starting with run-history removal) act over all registered kinds.
 */
import type { z } from 'zod';
import { createKeyedRegistry } from '../core/registry.ts';

/** Common fields every stored task-file record carries so the core store can validate and sort it. */
export interface TaskFileRecord {
  readonly id: string;
  readonly runId: string;
  readonly createdAt: string;
  readonly size: number;
  readonly sha256: string;
}

/** Facts the store computes for a newly published file and passes to a kind's `buildRecord`. */
export interface TaskFileBuildInput {
  readonly id: string;
  readonly runId: string;
  readonly name: string;
  readonly sourcePath: string;
  readonly createdAt: string;
  readonly size: number;
  readonly sha256: string;
  readonly bytes: Buffer;
}

/** Per-kind capacity caps enforced by the store on publish, read, list and index scans. */
export interface TaskFileLimits {
  readonly maxFileBytes: number;
  readonly maxFiles: number;
  readonly maxRunBytes: number;
}

/** Definition of one task-file kind. */
export interface TaskFileKind<TRecord extends TaskFileRecord = TaskFileRecord, TOptions = void> {
  readonly id: string;
  readonly folderSuffix: string;
  readonly limits: TaskFileLimits;
  readonly recordSchema: z.ZodType<TRecord>;
  buildRecord(input: TaskFileBuildInput, options?: TOptions): TRecord;
  /** Content prefix bytes needed during metadata-only reads for `computeOnRead`. Defaults to 0. */
  metadataPrefixBytes?(record: TRecord): number;
  /** Optional read-time transform that attaches computed fields from the record and read bytes. */
  computeOnRead?(record: TRecord, bytes: Buffer): TRecord;
}

const KIND_ID = /^[a-z][a-z0-9-]*$/;
const FOLDER_SUFFIX = /^[a-z0-9][a-z0-9-]*$/;

const kinds = createKeyedRegistry<string, TaskFileKind>({
  name: 'Task file kinds',
  bootHint: 'register every task file kind, then call sealTaskFileKinds() at the runtime boot boundary (boot.ts), or import a testkit that seals it.',
});
const suffixes = new Map<string, TaskFileKind>();

function isPositiveLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function checkShape(kind: TaskFileKind): void {
  if (typeof kind !== 'object' || kind === null) {
    throw new Error('Task file kinds: a kind definition must be an object.');
  }
  if (typeof kind.id !== 'string' || !KIND_ID.test(kind.id)) {
    throw new Error(`Task file kinds: invalid id ${JSON.stringify(kind.id)}.`);
  }
  if (typeof kind.folderSuffix !== 'string' || !FOLDER_SUFFIX.test(kind.folderSuffix)) {
    throw new Error(`Task file kinds: '${kind.id}' has an invalid folderSuffix ${JSON.stringify(kind.folderSuffix)}.`);
  }
  if (typeof kind.limits !== 'object' || kind.limits === null
    || !isPositiveLimit(kind.limits.maxFileBytes)
    || !isPositiveLimit(kind.limits.maxFiles)
    || !isPositiveLimit(kind.limits.maxRunBytes)) {
    throw new Error(`Task file kinds: '${kind.id}' needs positive integer limits (maxFileBytes, maxFiles, maxRunBytes).`);
  }
  if (typeof kind.recordSchema !== 'object' || kind.recordSchema === null || typeof kind.recordSchema.parse !== 'function') {
    throw new Error(`Task file kinds: '${kind.id}' needs a recordSchema.`);
  }
  if (typeof kind.buildRecord !== 'function') {
    throw new Error(`Task file kinds: '${kind.id}' needs a buildRecord function.`);
  }
  if (kind.metadataPrefixBytes !== undefined && typeof kind.metadataPrefixBytes !== 'function') {
    throw new Error(`Task file kinds: '${kind.id}' metadataPrefixBytes must be a function.`);
  }
  if (kind.computeOnRead !== undefined && typeof kind.computeOnRead !== 'function') {
    throw new Error(`Task file kinds: '${kind.id}' computeOnRead must be a function.`);
  }
}

/** Register a task file kind before sealing. Re-registering the same reference is a no-op. */
export function registerTaskFileKind<TRecord extends TaskFileRecord, TOptions = void>(kind: TaskFileKind<TRecord, TOptions>): void {
  const entry = kind as unknown as TaskFileKind;
  checkShape(entry);
  const existing = suffixes.get(entry.folderSuffix);
  if (existing && existing !== entry) {
    throw new Error(`Task file kinds: conflicting folderSuffix '${entry.folderSuffix}' between '${existing.id}' and '${entry.id}'.`);
  }
  kinds.register(entry.id, entry);
  suffixes.set(entry.folderSuffix, entry);
}

/** Close the task file kinds table at the boot boundary. */
export function sealTaskFileKinds(): void {
  kinds.seal();
}

/** Whether the task file kinds table is sealed. Never throws. */
export function taskFileKindsSealed(): boolean {
  return kinds.isSealed();
}

/** Registered kinds in registration order. Throws until sealed. */
export function registeredTaskFileKinds(): TaskFileKind[] {
  return kinds.values();
}

/** Look up one registered kind by id. Throws until sealed. */
export function taskFileKind(id: string): TaskFileKind | undefined {
  return kinds.get(id);
}
