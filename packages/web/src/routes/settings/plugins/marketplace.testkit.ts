import type { PluginMarketplaceEntry, PluginMarketplaceResponse, PluginMarketplaceSource } from '@open-mercato/cezar-api-client/contract/plugin-marketplace'

export const OK_SOURCE: PluginMarketplaceSource = { state: 'ok', syncedAt: '2026-12-25T09:00:00.000Z', refreshing: false, retryAt: null }

export const marketplace = (
  entries: PluginMarketplaceEntry[],
  sources: Partial<PluginMarketplaceResponse['sources']> = {},
): PluginMarketplaceResponse => ({ entries, sources: { npm: OK_SOURCE, github: OK_SOURCE, ...sources } })

/** An official npm plugin with its GitHub repository. */
export const WEBHOOKS: PluginMarketplaceEntry = {
  id: 'npm:@hearsay-tools/squawk-plugin-webhooks',
  name: '@hearsay-tools/squawk-plugin-webhooks',
  description: 'Sends a message to your endpoint when a task needs you.',
  version: '1.2.0',
  tier: 'official',
  format: 'npm',
  compatible: true,
  squawkEngine: '>=0.19.0',
  deprecated: null,
  npm: { name: '@hearsay-tools/squawk-plugin-webhooks', url: 'https://www.npmjs.com/package/@hearsay-tools/squawk-plugin-webhooks', integrity: 'sha512-fixture' },
  github: { fullName: 'hearsay-tools/squawk-plugin-webhooks', url: 'https://github.com/hearsay-tools/squawk-plugin-webhooks', stars: 1234 },
  installSource: '@hearsay-tools/squawk-plugin-webhooks',
  installCommand: 'hsq plugins install @hearsay-tools/squawk-plugin-webhooks',
}

/** A third-party GitHub repository with built files. */
const repository = (name: string, changes: Partial<PluginMarketplaceEntry> = {}): PluginMarketplaceEntry => {
  const url = `https://github.com/example-author/${name}`
  return {
    ...WEBHOOKS,
    id: `github:example-author/${name}`,
    name: `example-author/${name}`,
    description: null,
    version: '0.3.1',
    tier: 'third-party',
    format: 'prebuilt',
    npm: null,
    github: { fullName: `example-author/${name}`, url, stars: 1 },
    installSource: url,
    installCommand: `hsq plugins install ${url}`,
    ...changes,
  }
}

const NO_INSTALL = { installSource: null, installCommand: null }

export const REPORTS = repository('squawk-reports')
export const TOO_NEW = repository('too-new', { compatible: false, squawkEngine: '>=9.0.0', ...NO_INSTALL })
export const NO_RANGE = repository('no-range', { compatible: false, squawkEngine: null, ...NO_INSTALL })
export const SOURCE_ONLY = repository('source-only', { format: 'source-only', ...NO_INSTALL })
export const UNCHECKED = repository('unchecked', { format: 'unchecked', version: null, compatible: false, squawkEngine: null })

export const DEPRECATED: PluginMarketplaceEntry = {
  ...WEBHOOKS, id: 'npm:squawk-plugin-old', name: 'squawk-plugin-old', tier: 'third-party', deprecated: 'Use squawk-plugin-new.', github: null,
  npm: { name: 'squawk-plugin-old', url: 'https://www.npmjs.com/package/squawk-plugin-old', integrity: null },
  installSource: 'squawk-plugin-old', installCommand: 'hsq plugins install squawk-plugin-old',
}
