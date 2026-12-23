import { CONTRACT_ENTRIES } from '../cezar/src/plugin/contract-modules.ts'
import { checkWorkspaceResolution } from '../../scripts/check-workspace-resolution.mjs'
import { fileURLToPath } from 'node:url'
import { defineConfig, mergeConfig } from 'vitest/config'

checkWorkspaceResolution()

// Keep plugin imports behind the install check, including when Vite bundles this config.
const { default: viteConfig } = await import(new URL('./vite.config.ts', import.meta.url).href)

// Reuse the build config verbatim (root, React plugin, `@` → packages/web/src) and only add the
// test layer, so a component under test resolves its imports exactly like the shipped bundle.
export default mergeConfig(
  viteConfig,
  defineConfig({
    resolve: { dedupe: ['react', 'react-dom', 'react-router', '@testing-library/react'] },
    test: {
      name: 'web',
      // The card-view guard loads server card kinds from source, before the plugin package is built.
      alias: [
        { find: /^@hearsay-tools\/squawk\/cockpit-kit$/, replacement: fileURLToPath(new URL('./src/plugin-kit/index.ts', import.meta.url)) },
        { find: /^@hearsay-tools\/squawk\/cockpit-kit\/test$/, replacement: fileURLToPath(new URL('./src/plugin-kit/test.tsx', import.meta.url)) },
        { find: /^@hearsay-tools\/squawk\/plugin$/, replacement: fileURLToPath(new URL('../cezar/src/plugin/index.ts', import.meta.url)) },
        { find: /^@hearsay-tools\/squawk\/plugin\/feature$/, replacement: fileURLToPath(new URL('../cezar/src/plugin/feature.ts', import.meta.url)) },
        { find: /^@hearsay-tools\/squawk\/plugin\/cli$/, replacement: fileURLToPath(new URL('../cezar/src/plugin/cli-kit.ts', import.meta.url)) },
        { find: /^@hearsay-tools\/squawk-plugin-([a-z0-9-]+)\/screen$/, replacement: fileURLToPath(new URL('../../plugins/$1/src/screen/index.tsx', import.meta.url)) },
        ...Array.from(CONTRACT_ENTRIES, ([specifier, name]) => ({
          find: new RegExp(`^${specifier}$`),
          replacement: fileURLToPath(new URL(`../contract/src/${name}.ts`, import.meta.url)),
        })),
      ],
      environment: 'jsdom',
      // Keep ?raw text for stylesheet assertions without installing styles in jsdom.
      css: { include: [/\.css\?raw(?:&|$)/] },
      // Node 26 exposes undefined localStorage without --localstorage-file. Disable
      // the Node globals so Vitest installs jsdom's per-window storage instead
      // (hearsay-tools/cezarion#2454). Node 24 accepts this flag too.
      execArgv: ['--no-experimental-webstorage'],
      setupFiles: ['./vitest.setup.ts'],
      include: ['src/**/*.test.{ts,tsx}', '../cezar/src/features/*/screen-src/**/*.test.{ts,tsx}', '../../plugins/*/test/**/*.test.tsx'],
    },
  }),
)
