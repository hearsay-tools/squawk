import { describe, expect, it } from 'vitest';
import type { TaskCleanupPort, TaskCleanupProject } from '../workspaces/task-cleanup.ts';
import { createCleanupResolver } from './task-operations.ts';

type Serialize = <T>(key: string, operation: () => Promise<T>) => Promise<T>;

// Vitest fails the file on an unhandled rejection: a queue tail that rejects with the operation shows here.
describe('cleanup resolver without a session controller', () => {
  it('rejects only to the caller when a held operation fails', async () => {
    let serialized: Serialize | undefined;
    const port: TaskCleanupPort = {
      request: () => Promise.reject(new Error('unused')),
      armAfterRecovery: () => {},
      holdWorker: (workerId, operation) => serialized!(`worker:project:${workerId}`, operation),
      detach: () => {},
    };
    const resolve = createCleanupResolver(undefined, (_project, _attached, serialize) => { serialized = serialize; return port; });
    const cleanup = resolve({ id: 'project' } as TaskCleanupProject)!;

    await expect(cleanup.holdWorker('w', () => Promise.reject(new Error('denied')))).rejects.toThrow('denied');
    // The next holder of the same key still runs after a failed one.
    await expect(cleanup.holdWorker('w', async () => 'next')).resolves.toBe('next');
  });
});
