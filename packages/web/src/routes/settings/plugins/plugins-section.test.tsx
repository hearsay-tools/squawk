import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginMarketplaceResponse, PluginMarketplaceSource } from '@open-mercato/cezar-api-client/contract/plugin-marketplace'
import { createQueryClient } from '@/api/query-client'
import { useHealth } from '@/api/queries'
import { Toaster } from '@/components/ui/toaster'
import { checkTimeText } from '@/lib/format'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { installApiRoutes, jsonResponse, pendingResponse, type InstalledApiRoutes } from '@/test/fetch-routes'
import { DEPRECATED, marketplace, NO_RANGE, OK_SOURCE, REPORTS, SOURCE_ONLY, TOO_NEW, UNCHECKED, WEBHOOKS } from './marketplace.testkit'
import { PluginsSection } from './plugins-section'

vi.mock('@/api/queries', async importOriginal => ({ ...await importOriginal<object>(), useHealth: vi.fn() }))

type Answer = PluginMarketplaceResponse | Response | Promise<Response>
/** The searches that reached the server: `q`, then ` refresh` when the page asked for a new read. */
let searches: string[]
let answer: (q: string) => Answer
let routes: InstalledApiRoutes

const NOW = new Date('2026-12-25T10:00:00.000Z')
const never = () => new Promise<Response>(() => {})

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
  searches = []
  answer = () => marketplace([WEBHOOKS, REPORTS])
  vi.mocked(useHealth).mockReturnValue({ data: { version: '0.19.0' } } as ReturnType<typeof useHealth>)
  routes = installApiRoutes([{
    method: 'GET',
    path: /\/plugins\/marketplace(?:\?(.*))?$/,
    respond: async (_request, match) => {
      const params = new URLSearchParams(match?.[1])
      const q = params.get('q') ?? ''
      searches.push(params.get('refresh') === '1' ? `${q} refresh` : q)
      const body = await answer(q)
      return body instanceof Response ? body : jsonResponse(body)
    },
  }], { unmatched: pendingResponse })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  routes.restore()
  resetHostContextForTests()
})

const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))

async function open() {
  const client = createQueryClient()
  client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } })
  render(<QueryClientProvider client={client}><PluginsSection /><Toaster /></QueryClientProvider>)
  await settle()
  return client
}

const entry = (name: string) => screen.getByRole('heading', { name }).closest<HTMLElement>('li')!
const names = () => screen.queryAllByRole('heading', { level: 3 }).map(heading => heading.textContent)
const type = (value: string) => fireEvent.change(screen.getByRole('searchbox', { name: 'Search plugins' }), { target: { value } })
const down = (source: Partial<PluginMarketplaceSource> = {}): PluginMarketplaceSource =>
  ({ ...OK_SOURCE, state: 'offline', syncedAt: null, retryAt: '2026-12-25T10:01:00.000Z', ...source })
const time = (iso: string) => checkTimeText(new Date(iso), NOW)
const notice = (source: 'npm' | 'github') => document.querySelector(`[data-slot="plugin-source-notice"][data-source="${source}"]`)?.textContent

describe('an entry', () => {
  it('names the plugin, its tier, its compatibility, its version, its stars and its own pages', async () => {
    await open()
    const webhooks = within(entry(WEBHOOKS.name))
    for (const text of ['Official', 'Compatible', 'Version 1.2.0', `${(1234).toLocaleString()} stars`, WEBHOOKS.description!]) expect(webhooks.getByText(text)).toBeTruthy()
    const links = webhooks.getAllByRole('link')
    expect(links.map(link => link.getAttribute('href'))).toEqual([WEBHOOKS.npm!.url, WEBHOOKS.github!.url])
    expect(links.map(link => link.textContent)).toEqual([
      `npm page of ${WEBHOOKS.name} (opens in a new tab)`, `GitHub page of ${WEBHOOKS.name} (opens in a new tab)`,
    ])
    const reports = within(entry(REPORTS.name))
    expect(reports.getByText('Third-party')).toBeTruthy()
    expect(reports.getByText('1 star')).toBeTruthy()
    expect(reports.getAllByRole('link')).toHaveLength(1)
  })

  it('copies the exact install command and says when it cannot', async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('blocked'))
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    await open()
    expect(within(entry(REPORTS.name)).getByText(REPORTS.installCommand!).tagName).toBe('CODE')
    const button = screen.getByRole('button', { name: `Copy the install command of ${REPORTS.name}` })
    fireEvent.click(button)
    await settle()
    expect(writeText).toHaveBeenCalledWith(REPORTS.installCommand)
    expect(screen.getByText('Command copied')).toBeTruthy()
    fireEvent.click(button)
    await settle()
    expect(screen.getByText('Could not copy the command')).toBeTruthy()
  })

  it.each([
    ['names the range and the running version', TOO_NEW, 'Not compatible', 'Needs Squawk >=9.0.0. This cockpit runs 0.19.0.'],
    ['says that the plugin names no range', NO_RANGE, 'Not compatible', 'The plugin names no valid range of Squawk versions (engines.squawk). This cockpit runs 0.19.0.'],
    ['says that the versions are unknown', UNCHECKED, 'Not checked', 'Squawk could not read the details of this plugin, so its supported Squawk versions are unknown.'],
    ['says that there are no built files', SOURCE_ONLY, 'Compatible', 'This repository has no built files.'],
    ['shows the deprecation text', DEPRECATED, 'Compatible', 'Deprecated: Use squawk-plugin-new.'],
  ])('%s', async (_name, plugin, badge, note) => {
    answer = () => marketplace([plugin])
    await open()
    expect(within(entry(plugin.name)).getByText(badge)).toBeTruthy()
    expect(within(entry(plugin.name)).getByText(note)).toBeTruthy()
    expect(within(entry(plugin.name)).queryByRole('button', { name: /^Copy/ }) !== null).toBe(plugin.installCommand !== null)
  })

  it('shows the text of an author as plain text', async () => {
    const text = '<b>Free</b> <a href="https://example.test">https://example.test</a>'
    answer = () => marketplace([{ ...REPORTS, description: text, deprecated: text }])
    await open()
    expect(screen.getByText(text).childElementCount).toBe(0)
    expect(screen.getByText(`Deprecated: ${text}`).childElementCount).toBe(0)
    expect(within(entry(REPORTS.name)).getAllByRole('link').map(link => link.getAttribute('href'))).toEqual([REPORTS.github!.url])
  })

  it('leaves the running version out while it is unknown', async () => {
    vi.mocked(useHealth).mockReturnValue({ data: undefined } as ReturnType<typeof useHealth>)
    answer = () => marketplace([TOO_NEW])
    await open()
    expect(screen.getByText('Needs Squawk >=9.0.0.')).toBeTruthy()
  })
})

describe('search and filters', () => {
  it('asks the server 300 ms after the last key and keeps the list until the answer', async () => {
    await open()
    type('rep')
    await settle(299)
    type(' reports ')
    await settle(299)
    expect(searches).toEqual([''])
    let reply!: (response: Response) => void
    answer = () => new Promise(resolve => { reply = resolve })
    await settle(1)
    expect(searches).toEqual(['', 'reports'])
    expect(screen.getByText('Searching…')).toBeTruthy()
    expect(names()).toEqual([WEBHOOKS.name, REPORTS.name])
    reply(jsonResponse(marketplace([REPORTS])))
    await settle()
    expect(names()).toEqual([REPORTS.name])
    expect(screen.getByText('1 plugin')).toBeTruthy()
  })

  it('takes at most 100 characters', async () => {
    await open()
    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search plugins' }).maxLength).toBe(100)
  })

  it('filters by tier and by compatibility without a request', async () => {
    answer = () => marketplace([WEBHOOKS, REPORTS, TOO_NEW, UNCHECKED])
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Official' }))
    expect(names()).toEqual([WEBHOOKS.name])
    fireEvent.click(screen.getByRole('button', { name: 'Third-party' }))
    expect(names()).toEqual([REPORTS.name, TOO_NEW.name, UNCHECKED.name])
    fireEvent.click(screen.getByRole('switch', { name: 'Compatible only' }))
    expect(names()).toEqual([REPORTS.name])
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    expect(names()).toEqual([WEBHOOKS.name, REPORTS.name])
    expect(searches).toEqual([''])
  })

  it('clears the search and the filters from the empty state', async () => {
    answer = q => marketplace(q === '' ? [WEBHOOKS] : [])
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Third-party' }))
    fireEvent.click(screen.getByRole('switch', { name: 'Compatible only' }))
    type('nothing')
    await settle(300)
    await settle()
    expect(screen.getByRole('heading', { name: 'No plugins match' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clear search and filters' }))
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Marketplace results' }))
    await settle(300)
    await settle()
    expect(names()).toEqual([WEBHOOKS.name])
    expect(screen.getByRole<HTMLInputElement>('searchbox').value).toBe('')
    expect(screen.getByRole('button', { name: 'All' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false')
  })

  it('offers nothing to clear when the marketplace itself is empty', async () => {
    answer = () => marketplace([])
    await open()
    expect(screen.getByRole('heading', { name: 'No plugins found' })).toBeTruthy()
    expect(screen.getByText('0 plugins').className).toContain('sr-only')
    expect(screen.queryByRole('button', { name: 'Clear search and filters' })).toBeNull()
  })
})

describe('sources', () => {
  const skeleton = () => document.querySelector('[data-slot="plugins-skeleton"]')

  it('shows skeleton rows until a source gives its first answer', async () => {
    answer = never
    await open()
    expect(skeleton()).not.toBeNull()
    cleanup()
    const reading: PluginMarketplaceSource = { state: 'stale', syncedAt: null, refreshing: true, retryAt: null }
    answer = () => marketplace([], { npm: reading, github: reading })
    await open()
    expect(skeleton()).not.toBeNull()
    expect(screen.getByText('Loading plugins…')).toBeTruthy()
    expect(notice('github')).toBeUndefined()
    answer = () => marketplace([WEBHOOKS], { github: reading })
    await settle(2_000)
    expect(names()).toEqual([WEBHOOKS.name])
    expect(notice('github')).toBe('GitHub has not answered yet.')
  })

  it.each([
    ['offline', down(), `GitHub did not answer. Next try: ${time('2026-12-25T10:01:00.000Z')}.`],
    ['limited', down({ state: 'rate-limited', syncedAt: '2026-12-25T08:00:00.000Z' }),
      `GitHub accepts no more requests at the moment. Its results are from ${time('2026-12-25T08:00:00.000Z')}. Next try: ${time('2026-12-25T10:01:00.000Z')}.`],
  ])('keeps the results of npm and names the next try while GitHub is %s', async (_state, github, text) => {
    answer = () => marketplace([WEBHOOKS], { github })
    await open()
    expect(names()).toEqual([WEBHOOKS.name])
    expect(notice('npm')).toBeUndefined()
    expect(notice('github')).toBe(text)
    answer = () => marketplace([WEBHOOKS, REPORTS])
    await settle(60_000)
    expect(notice('github')).toBeUndefined()
    expect(names()).toEqual([WEBHOOKS.name, REPORTS.name])
  })

  it('shows saved results with their time while both sources are offline', async () => {
    const saved = down({ syncedAt: '2026-12-24T08:00:00.000Z' })
    answer = () => marketplace([WEBHOOKS], { npm: saved, github: saved })
    await open()
    expect(names()).toEqual([WEBHOOKS.name])
    for (const source of ['npm', 'github'] as const) expect(notice(source)).toContain(`Its results are from ${time('2026-12-24T08:00:00.000Z')}.`)
  })

  it('explains itself and retries when both sources are offline with nothing saved', async () => {
    answer = () => marketplace([], { npm: down(), github: down() })
    await open()
    expect(screen.getByRole('heading', { name: 'The plugin list is not available' })).toBeTruthy()
    answer = () => jsonResponse({ error: 'the server is busy' }, 503)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await settle()
    expect(screen.getByRole('alert').textContent).toContain('the server is busy')
    let reply!: (response: Response) => void
    answer = () => new Promise(resolve => { reply = resolve })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Retrying…' }))
    await settle()
    reply(jsonResponse(marketplace([WEBHOOKS])))
    await settle()
    expect(searches).toEqual(['', ' refresh', ' refresh'])
    expect(names()).toEqual([WEBHOOKS.name])
  })

  it('shows the loading rows, not the failure of the search before, until a new search has its answer', async () => {
    answer = () => marketplace([], { npm: down(), github: down() })
    await open()
    let reply!: (response: Response) => void
    answer = () => new Promise(resolve => { reply = resolve })
    type('reports')
    await settle(300)
    expect(searches).toEqual(['', 'reports'])
    expect(screen.queryByRole('heading', { name: 'The plugin list is not available' })).toBeNull()
    expect(notice('npm')).toBeUndefined()
    expect(skeleton()).not.toBeNull()
    reply(jsonResponse(marketplace([], { npm: down(), github: down() })))
    await settle()
    expect(screen.getByRole('heading', { name: 'The plugin list is not available' })).toBeTruthy()
    expect(notice('npm')).toContain('npm did not answer.')
  })

  it('drops the failure to load when the next search starts', async () => {
    answer = () => jsonResponse({ error: 'no list' }, 500)
    await open()
    type('reports')
    await settle()
    expect(screen.queryByRole('heading', { name: 'The plugin list did not load' })).toBeNull()
    expect(skeleton()).not.toBeNull()
  })

  it('keeps the answer of a new search when the Retry of the search before ends later', async () => {
    answer = () => marketplace([], { npm: down(), github: down() })
    await open()
    let reply!: (response: Response) => void
    answer = () => new Promise(resolve => { reply = resolve })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await settle()
    let find!: (response: Response) => void
    answer = () => new Promise(resolve => { find = resolve })
    type('reports')
    await settle(300)
    find(jsonResponse(marketplace([REPORTS])))
    await settle()
    reply(jsonResponse(marketplace([WEBHOOKS])))
    await settle()
    expect(searches).toEqual(['', ' refresh', 'reports'])
    expect(names()).toEqual([REPORTS.name])
  })

  it('offers Retry when the cockpit server gives no list', async () => {
    answer = () => jsonResponse({ error: 'no list' }, 500)
    await open()
    expect(screen.getByRole('heading', { name: 'The plugin list did not load' })).toBeTruthy()
    answer = () => marketplace([WEBHOOKS])
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await settle()
    expect(names()).toEqual([WEBHOOKS.name])
    // The button went away with the failure.
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Marketplace results' }))
  })

  it('keeps the list when a later read fails', async () => {
    const client = await open()
    answer = () => jsonResponse({ error: 'no list' }, 500)
    await act(() => client.invalidateQueries({ queryKey: ['workspace', 'plugins'] }))
    await settle()
    expect(names()).toEqual([WEBHOOKS.name, REPORTS.name])
    expect(screen.getByRole('alert').textContent).toContain('The list did not refresh')
  })
})

describe('a remote host', () => {
  it('is named, gets the command, and causes no plugin request', async () => {
    initHostContext({ pathname: '/h/builder/settings/global/plugins' })
    const client = createQueryClient()
    render(<QueryClientProvider client={client}><PluginsSection /></QueryClientProvider>)
    await settle(1_000)
    expect(document.querySelector('[data-slot="plugins-section"]')!.textContent).toContain('builder manages its own plugins.')
    expect(screen.getByText('hsq plugins install <source>').tagName).toBe('CODE')
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(searches).toEqual([])
    expect(routes.requests.filter(({ url }) => url.includes('/plugins'))).toEqual([])
  })
})
