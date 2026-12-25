// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginMarketplaceSource } from '@open-mercato/cezar-api-client/contract/plugin-marketplace'
import { marketplacePollDelay } from './plugin-marketplace'

const NOW = Date.parse('2026-12-25T10:00:00.000Z')
const ok: PluginMarketplaceSource = { state: 'ok', syncedAt: '2026-12-25T09:59:00.000Z', refreshing: false, retryAt: null }
const downUntil = (time: string): PluginMarketplaceSource => ({ ...ok, state: 'offline', retryAt: `2026-12-25T${time}.000Z` })

beforeEach(() => { vi.useFakeTimers({ now: NOW }) })
afterEach(() => { vi.useRealTimers() })

describe('marketplacePollDelay', () => {
  it.each([
    ['no answer yet', undefined, false],
    ['two fresh sources', { npm: ok, github: ok }, false],
    ['a source that is being read', { npm: downUntil('10:01:00'), github: { ...ok, refreshing: true } }, 2_000],
    ['the earlier of two next tries', { npm: downUntil('10:01:00'), github: downUntil('10:00:30') }, 30_000],
    ['a next try that is already due', { npm: downUntil('09:00:00'), github: ok }, 5_000],
  ])('%s', (_name, sources, delay) => {
    expect(marketplacePollDelay(sources && { entries: [], sources }, NOW)).toBe(delay)
  })
})
