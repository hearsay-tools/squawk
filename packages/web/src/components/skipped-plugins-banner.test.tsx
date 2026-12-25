import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { FailedPluginHealthEntry } from '@open-mercato/cezar-api-client/contract/health'
import { SkippedPluginsBanner } from './skipped-plugins-banner'

const state = vi.hoisted(() => ({
  failed: [] as FailedPluginHealthEntry[],
  omitPlugins: false,
}))

vi.mock('@/api/queries', () => ({
  useHealth: () => ({
    data: state.omitPlugins ? {} : { plugins: { loaded: [], failed: state.failed } },
  }),
}))

afterEach(() => {
  cleanup()
  state.failed = []
  state.omitPlugins = false
})

describe('SkippedPluginsBanner', () => {
  it('renders nothing when no plugin failed or when health omits plugins', () => {
    const empty = render(<MemoryRouter><SkippedPluginsBanner /></MemoryRouter>)
    expect(empty.container.querySelector('[data-slot="skipped-plugins-banner"]')).toBeNull()
    cleanup()

    state.omitPlugins = true
    const older = render(<MemoryRouter><SkippedPluginsBanner /></MemoryRouter>)
    expect(older.container.querySelector('[data-slot="skipped-plugins-banner"]')).toBeNull()
  })

  it('shows each skipped plugin with its source, version and reason, and formats inline commands', () => {
    state.failed = [
      {
        name: 'reports',
        source: 'installed',
        version: '0.19.0',
        error: 'incompatible Squawk version; run `hsq plugins` on the host for details',
      },
      {
        name: 'broken-host',
        source: 'host',
        error: 'missing index.mjs or index.js',
      },
    ]
    const { container } = render(<MemoryRouter><SkippedPluginsBanner /></MemoryRouter>)
    const banner = container.querySelector('[data-slot="skipped-plugins-banner"]')!
    expect(banner.getAttribute('role')).toBe('alert')
    expect(banner.textContent).toContain('2 plugins skipped')

    const items = [...container.querySelectorAll('[data-slot="skipped-plugin-item"]')]
    expect(items).toHaveLength(2)
    expect(items[0]!.getAttribute('data-plugin')).toBe('reports')
    expect(items[0]!.textContent).toContain('reports')
    expect(items[0]!.textContent).toContain('v0.19.0')
    expect(items[0]!.textContent).toContain('(installed)')
    expect(items[0]!.textContent).toContain('incompatible Squawk version')
    expect(items[0]!.querySelector('code')?.textContent).toBe('hsq plugins')

    expect(items[1]!.getAttribute('data-plugin')).toBe('broken-host')
    expect(items[1]!.textContent).toContain('(host)')
    expect(items[1]!.textContent).toContain('missing index.mjs or index.js')

    expect(screen.getByRole('link', { name: 'Tools diagnostics' }).getAttribute('href')).toBe('/tools')
    expect(screen.getByRole('link', { name: 'Plugins' }).getAttribute('href')).toBe('/settings/global/plugins')
  })

  it('hides the dismissed list for the session and reappears if the skipped plugins change', () => {
    state.failed = [
      { name: 'alpha', source: 'installed', error: 'incompatible Squawk version; run `hsq plugins` on the host for details' },
    ]
    const { container, rerender } = render(<MemoryRouter><SkippedPluginsBanner /></MemoryRouter>)
    expect(container.querySelector('[data-slot="skipped-plugins-banner"]')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss skipped plugins alert' }))
    expect(container.querySelector('[data-slot="skipped-plugins-banner"]')).toBeNull()

    state.failed = [
      { name: 'alpha', source: 'installed', error: 'the installed plugin changed after it was trusted; run `hsq plugins` on the host for details' },
    ]
    rerender(<MemoryRouter><SkippedPluginsBanner /></MemoryRouter>)
    expect(container.querySelector('[data-slot="skipped-plugins-banner"]')).not.toBeNull()
    expect(container.textContent).toContain('changed after it was trusted')
  })

  it('omits the Tools diagnostics link when already on /tools', () => {
    state.failed = [{ name: 'alpha', source: 'host', error: 'missing index.mjs or index.js' }]
    render(<MemoryRouter initialEntries={['/tools']}><SkippedPluginsBanner /></MemoryRouter>)
    expect(screen.queryByRole('link', { name: 'Tools diagnostics' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Plugins' })).toBeTruthy()
  })

  it('omits the Plugins link when already on the plugins page', () => {
    state.failed = [{ name: 'alpha', source: 'host', error: 'missing index.mjs or index.js' }]
    render(<MemoryRouter initialEntries={['/settings/global/plugins']}><SkippedPluginsBanner /></MemoryRouter>)
    expect(screen.queryByRole('link', { name: 'Plugins' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Tools diagnostics' })).toBeTruthy()
  })
})
