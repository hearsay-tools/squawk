import { afterEach, describe, expect, it } from 'vitest';
import type { TaskCleanupPort, TaskCleanupProject } from '../workspaces/task-cleanup.ts';
import { createCleanupResolver } from './task-operations.ts';

type Serialize = <T>(key: string, operation: () => Promise<T>) => Promise<T>;

describe('cleanup resolver without a session controller', () => {
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => { unhandled.push(reason); };
  afterEach(() => { process.off('unhandledRejection', record); unhandled.length = 0; });

  it('rejects only to the caller when a held operation fails', async () => {
    process.on('unhandledRejection', record);
    let serialized: Serialize | undefined;
    const port: TaskCleanupPort = {
      request: () => Promise.reject(new Error('unused')),
      armAfterRecovery: () => {},
      holdWorker: (workerId, operation) => serialized!(`worker:project:${workerId}`, operation),
      detach: () => {},
    };
    const resolve = createCleanupResolver(undefined, (_project, _attached, serialize) => { serialized = serialize; return port; });
    const project = { id: 'project' } as TaskCleanupProject;
    const cleanup = resolve(project)!;

    await expect(cleanup.holdWorker('w', () => Promise.reject(new Error('denied')))).rejects.toThrow('denied');
    // The next holder of the same key still runs after a failed one.
    await expect(cleanup.holdWorker('w', async () => 'next')).resolves.toBe('next');
    expect(unhandled).toEqual([]);
  });
});
