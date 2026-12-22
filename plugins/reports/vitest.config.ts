import { defineConfig } from 'vitest/config';

/** For a copy of this package on its own, after `npm run build`. The Squawk repository runs the same tests from source. */
export default defineConfig({
  test: {
    projects: [
      { test: { name: 'server', environment: 'node', include: ['test/**/*.test.ts'], testTimeout: 30_000 } },
      { test: { name: 'screen', environment: 'jsdom', include: ['test/**/*.test.tsx'], css: { include: [/\.css\?raw(?:&|$)/] } } },
    ],
  },
});
