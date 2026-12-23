import { CONTRACT_ENTRIES } from './src/plugin/contract-modules.ts'
import { checkWorkspaceResolution } from '../../scripts/check-workspace-resolution.mjs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

checkWorkspaceResolution()

// The service + CLI suite: Node ESM, no DOM, no bundler. `test/` is deliberately NOT included
// — those are the node:test suites (`npm run test:unit`, `npm run test:package`), which pack
// and install the real tarball and must not run inside the fast unit gate.
export default defineConfig({
  // The public plugin entry: the built package resolves it through `exports`; source and tests map
  // it here, as tsconfig.json `paths` does for the typechecker.
  resolve: {
    alias: [
      { find: /^@hearsay-tools\/squawk\/plugin$/, replacement: fileURLToPath(new URL('./src/plugin/index.ts', import.meta.url)) },
      ...Array.from(CONTRACT_ENTRIES, ([specifier, name]) => ({
        find: new RegExp(`^${specifier}$`),
        replacement: fileURLToPath(new URL(`../contract/src/${name}.ts`, import.meta.url)),
      })),
      { find: /^@hearsay-tools\/squawk\/plugin\/runtime$/, replacement: fileURLToPath(new URL('./src/plugin/runtime.ts', import.meta.url)) },
      { find: /^@hearsay-tools\/squawk\/plugin\/model-settings$/, replacement: fileURLToPath(new URL('./src/plugin/model-settings.ts', import.meta.url)) },
      { find: /^@hearsay-tools\/squawk\/plugin\/managed-cli$/, replacement: fileURLToPath(new URL('./src/plugin/managed-cli.ts', import.meta.url)) },
      { find: /^@hearsay-tools\/squawk\/plugin\/pi-rpc$/, replacement: fileURLToPath(new URL('./src/plugin/pi-rpc.ts', import.meta.url)) },
      { find: /^@hearsay-tools\/squawk\/plugin\/feature$/, replacement: fileURLToPath(new URL('./src/plugin/feature.ts', import.meta.url)) },
      { find: /^@hearsay-tools\/squawk\/plugin\/cli$/, replacement: fileURLToPath(new URL('./src/plugin/cli-kit.ts', import.meta.url)) },
      { find: /^@hearsay-tools\/squawk\/plugin\/acp$/, replacement: fileURLToPath(new URL('./src/plugin/acp.ts', import.meta.url)) },
      { find: /^@hearsay-tools\/squawk\/plugin\/test$/, replacement: fileURLToPath(new URL('./src/plugin/test-kit.ts', import.meta.url)) },
      { find: /^@hearsay-tools\/squawk-plugin-([a-z0-9-]+)$/, replacement: fileURLToPath(new URL('../../plugins/$1/src/index.ts', import.meta.url)) },
    ],
  },
  test: {
    name: 'server',
    environment: 'node',
    include: ['src/**/*.test.ts', '../../plugins/*/test/**/*.test.ts'],
    exclude: ['src/features/*/screen-src/**'],
    // Pins HSQ_HOME to a per-worker sandbox so no case can write the developer's
    // real ~/.cezar — see the file for the failure it prevents.
    setupFiles: ['./vitest.setup.ts'],
    // The default 5 s is not enough for a test that opens a fresh runs.db under disk-write
    // pressure (hearsay-tools/cezarion#1043). Each such test pays real SQLite fsyncs: creating
    // the database and switching it to WAL, the import backup, and the checkpoint on the last
    // close. strace counted 6-7 per test on average in src/runs and 14-16 in the store suites'
    // reopen tests. hearsay-tools/cezarion#1038 measured store.close(), which is 2 of those
    // fsyncs, at 2.15-2.3 s under 4 writers plus `sync` every 0.5 s: about 1.1 s each.
    // 16 x 1.1 s = 17.6 s. With every fsync delayed by 1.1 s, the two tests the issue names
    // took 12.2 s and 17.7 s, so 30 s leaves room for CPU load on top. Hooks open and close
    // stores too, so they get the same bound. A handful of tests issue 20-80 fsyncs and can
    // still exceed it at that cost. Production keeps its real fsyncs (journal_mode=WAL,
    // synchronous=NORMAL), and so do the tests: run-database.test.ts still pins those pragmas.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
