import { vi } from 'vitest';

// Keep the real dispatch, runner and host-plugin boot, but discover no bundled features.
// Unlike booting in setup, this leaves the decision to boot to the command under test.
vi.mock('./plugin/bundled-features.ts', async original => ({
  ...await original<typeof import('./plugin/bundled-features.ts')>(),
  bundledFeatureFolders: () => [],
}));
