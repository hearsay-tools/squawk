import { join } from 'node:path';
import { vi } from 'vitest';

// The crash matrix needs the old writer to create real worktrees, receipts and journals.
// Emulate its pre-move layout only in the engine suites. Entry and recovery tests use the real layout.
vi.mock('../project-paths.ts', async original => {
  const paths = await original<typeof import('../project-paths.ts')>();
  return {
    ...paths,
    projectNeedsMigration: () => false,
    projectPaths(root: string) {
      if (!paths.projectNeedsMigration(root)) return paths.projectPaths(root);
      const write = join(root, '.ai/cezar');
      return { write, reads: [write] };
    },
    isFallbackProjectPath: (root: string, path: string) => !paths.projectNeedsMigration(root) && paths.isFallbackProjectPath(root, path),
    fallbackProjectWriteError: (path: string) => {
      const root = path.split('/.ai/cezar/')[0]!;
      return paths.projectNeedsMigration(root) ? undefined : paths.fallbackProjectWriteError(path);
    },
  };
});
