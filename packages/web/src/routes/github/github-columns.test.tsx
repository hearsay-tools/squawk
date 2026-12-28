import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { ListViewportResizeObserver } from './github-geometry.testkit'
import { currentUrl, GITHUB, jsonResponse, PR_137, renderAt, rowLink, rows, stubFetch } from './github.testkit'

const prs = Array.from({ length: 12 }, (_, index) => {
  const number = 205 - index
  return { ...PR_137, checks: null, number, url: `https://github.com/acme/demo/pull/${number}` }
})

let width = 1100
beforeEach(() => {
  width = 1100
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('ResizeObserver', class extends ListViewportResizeObserver {
    constructor(private readonly resize: ResizeObserverCallback) { super(resize) }
    override observe(target: Element) {
      if (!target.matches('[data-slot="gh-page"]')) return super.observe(target)
      this.resize([{ target, contentRect: { width } } as ResizeObserverEntry], this)
    }
  })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const previewRows = () => rows().filter(row => row.closest('[data-slot="gh-preview"]')).map(row => Number(row.dataset.number))

it('at 1100px shows the first ten of All open from the same read, independent of issue filters and late states', async () => {
  let reply!: (response: Response) => void
  const answer = new Promise<Response>(resolve => { reply = resolve })
  const ten = prs.slice(0, 10).map(pr => pr.number)
  const sent = stubFetch({
    'GET /api/v1/github?limit=50': () => jsonResponse({ ...GITHUB, prs, prsTotal: 74 }),
    [`GET /api/v1/github/ref-status?prs=${encodeURIComponent([...ten].reverse().join(','))}`]: () => answer,
  })
  const path = '/github?filter=all&q=142&label=bug'
  renderAt(path)
  await waitFor(() => expect(previewRows()).toEqual(ten))
  expect(rows()).toHaveLength(11)
  expect(screen.getByText('· 74')).toBeTruthy()
  expect(document.querySelector('[data-slot="gh-tabs"]')).toBeNull()
  expect(rowLink(205).querySelector('[data-slot="gh-row-labels"]')).toBeNull()
  reply(jsonResponse({ available: true, prs: { 199: 'checks-failing' }, issues: {}, recheckAfterMs: null }))
  await waitFor(() => expect(rowLink(199).querySelector('[data-slot="gh-row-status"]')?.textContent).toBe('Checks failing'))
  expect(previewRows()).toEqual(ten)
  expect(sent.filter(r => r.path.startsWith('/api/v1/github?'))).toHaveLength(1)
  expect(sent.filter(r => r.path.includes('/github/checks'))).toHaveLength(0)
  fireEvent.click(rowLink(199))
  await waitFor(() => expect(currentUrl()).toBe('/github/prs/199'))
  fireEvent.click(await screen.findByText('Back to the list'))
  await waitFor(() => expect(currentUrl()).toBe(path))
  expect(rowLink(199).dataset.returning).toBe('true')
  expect(screen.getByRole<HTMLInputElement>('searchbox').value).toBe('142')
})

it('reports a lower bound without a server total and links to the full PR tab with its labels and way back', async () => {
  stubFetch({ 'GET /api/v1/github?limit=50': () => jsonResponse({ ...GITHUB, prs, prsNextCursor: 'more' }) })
  renderAt('/github')
  expect((await screen.findByText('· 12+')).title).toContain('At least 12')
  fireEvent.click(screen.getByText('All pull requests'))
  await waitFor(() => expect(rows()).toHaveLength(12))
  expect(currentUrl()).toBe('/github/prs')
  expect(previewRows()).toEqual([])
  expect(rowLink(205).querySelector('[data-slot="gh-row-labels"]')).not.toBeNull()
  fireEvent.click(screen.getByRole('link', { name: 'Issues · 2' }))
  await waitFor(() => expect(previewRows()).toHaveLength(10))
})

it('at 1099px mounts only the active tab, one set of chips and one search', async () => {
  width = 1099
  stubFetch()
  renderAt('/github')
  await waitFor(() => expect(rows()).toHaveLength(2))
  expect(document.querySelector('[data-slot="gh-preview"]')).toBeNull()
  expect(document.querySelectorAll('[data-slot="gh-filter-pills"]')).toHaveLength(1)
  expect(screen.getAllByRole('searchbox')).toHaveLength(1)
  fireEvent.click(screen.getByRole('link', { name: 'Pull requests · 1' }))
  await waitFor(() => expect(rows()).toHaveLength(1))
  expect(rowLink(137).dataset.kind).toBe('pr')
})
