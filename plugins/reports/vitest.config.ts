import { defineConfig } from 'vitest/config';

/** For a copy of this package on its own, after `npm run build`. The Squawk repository runs the same tests from source. */
export default defineConfig({
  test: {
    projects: [
      { test: { name: 'server', environment: 'node', include: ['test/**/*.test.ts'], testTimeout: 30_000 } },
      { test: {
        name: 'screen', environment: 'jsdom', include: ['test/**/*.test.tsx'], css: { include: [/\.css\?raw(?:&|$)/] },
        // Node and Vitest resolve react-router to different files. Inlined, the test kit shares the copy of the tests.
        server: { deps: { inline: [/\/node_modules\/@hearsay-tools\/squawk\//] } },
      } },
    ],
  },
});
