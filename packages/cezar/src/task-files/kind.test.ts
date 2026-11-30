import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { TaskFileKind, TaskFileRecord } from './kind.ts';

const baseSchema = z.object({
  id: z.uuid(),
  runId: z.uuid(),
  createdAt: z.iso.datetime(),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

function makeKind(id: string, folderSuffix: string): TaskFileKind<TaskFileRecord> {
  return {
    id,
    folderSuffix,
    limits: { maxFileBytes: 64, maxFiles: 4, maxRunBytes: 128 },
    recordSchema: baseSchema,
    buildRecord: ({ id: fileId, runId, createdAt, size, sha256 }) => ({ id: fileId, runId, createdAt, size, sha256 }),
  };
}

describe('task file kinds registry', () => {
  it('fails closed until sealed with an error naming boot.ts', async () => {
    vi.resetModules();
    const kinds = await import('./kind.ts');
    const removal = await import('./removal-slot.ts');
    expect(kinds.taskFileKindsSealed()).toBe(false);
    expect(() => kinds.registeredTaskFileKinds()).toThrow(/boot\.ts/);
    expect(() => kinds.taskFileKind('artifact')).toThrow(/boot\.ts/);
    expect(() => removal.taskFilesRemovalCleanup.removed('12345678-1234-4234-8234-123456789012', '/tmp/data')).toThrow(/boot\.ts/);
  });

  it('registers, seals, allows idempotent re-registration and rejects conflicts or late additions', async () => {
    vi.resetModules();
    const kinds = await import('./kind.ts');
    const first = makeKind('alpha', 'alphas');
    const duplicateId = makeKind('alpha', 'other');
    const duplicateSuffix = makeKind('beta', 'alphas');
    const late = makeKind('gamma', 'gammas');

    kinds.registerTaskFileKind(first);
    // Same-reference re-registration is a no-op before and after sealing.
    kinds.registerTaskFileKind(first);
    expect(() => kinds.registerTaskFileKind(duplicateId)).toThrow(/conflicting/i);
    expect(() => kinds.registerTaskFileKind(duplicateSuffix)).toThrow(/folderSuffix/);

    kinds.sealTaskFileKinds();
    expect(kinds.taskFileKindsSealed()).toBe(true);
    kinds.registerTaskFileKind(first);
    expect(() => kinds.registerTaskFileKind(late)).toThrow(/sealed/i);
    expect(kinds.registeredTaskFileKinds()).toEqual([first]);
    expect(kinds.taskFileKind('alpha')).toBe(first);
    expect(kinds.taskFileKind('missing')).toBeUndefined();
  });

  it('rejects invalid kind definitions', async () => {
    vi.resetModules();
    const kinds = await import('./kind.ts');
    expect(() => kinds.registerTaskFileKind({ ...makeKind('Bad_Id', 'ok') })).toThrow(/invalid id/i);
    expect(() => kinds.registerTaskFileKind({ ...makeKind('ok', '../escape') })).toThrow(/folderSuffix/i);
    expect(() => kinds.registerTaskFileKind({ ...makeKind('ok', 'ok'), limits: { maxFileBytes: 0, maxFiles: 1, maxRunBytes: 1 } })).toThrow(/limits/i);
  });
});
