import type { InstalledPlugin, PluginReview } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { WEBHOOKS } from './marketplace.testkit'

export const digestOf = (letter: string) => `sha256:${letter.repeat(64)}`

/** A third-party npm package that nobody installed. */
export const NOTES_REVIEW: PluginReview = {
  id: 'notes', packageName: '@ann/notes', version: '1.0.0', squawkEngine: '>=0.19.0', tier: 'third-party', officialProof: null,
  source: { kind: 'npm', spec: '@ann/notes', packageName: '@ann/notes', integrity: 'sha512-notes' },
  digest: digestOf('a'), previous: null, unchanged: false,
}
export const OFFICIAL_REVIEW: PluginReview = {
  ...NOTES_REVIEW, id: 'webhooks', packageName: WEBHOOKS.name, version: '1.2.0', tier: 'official', officialProof: null,
  source: { kind: 'npm', spec: WEBHOOKS.name, packageName: WEBHOOKS.name, integrity: 'sha512-webhooks' }, digest: digestOf('b'),
}

/** An installed npm plugin that this server runs. */
export const NOTES: InstalledPlugin = {
  id: 'notes', origin: 'installed', tier: 'third-party', packageName: '@ann/notes', version: '1.0.0', loadedVersion: '1.0.0',
  source: NOTES_REVIEW.source, state: 'active', skipReason: null, actions: ['update', 'remove'],
}
export const WEBHOOKS_INSTALLED: InstalledPlugin = {
  ...NOTES, id: 'webhooks', tier: 'official', packageName: WEBHOOKS.name, version: '1.2.0', source: OFFICIAL_REVIEW.source,
}
export const BUNDLED: InstalledPlugin = {
  id: 'automations', origin: 'bundled', tier: 'bundled', packageName: null, version: null, loadedVersion: null, source: null, state: 'active', skipReason: null, actions: [],
}
export const MANUAL: InstalledPlugin = {
  ...BUNDLED, id: 'my-tool', origin: 'manual', tier: 'local', version: '0.1.0', loadedVersion: '0.1.0', source: { kind: 'folder' },
}
