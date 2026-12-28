import { act, cleanup, fireEvent, renderHook, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetToasts } from '@/components/ui/toaster'

import { useGithubFilterParam, useGithubListFilters } from './use-github-filters'
import { ListViewportResizeObserver } from './github-geometry.testkit'
import { currentUrl, rowLink, GITHUB, ISSUE_139, ISSUE_142, jsonResponse, renderAt, rows, stubFetch } from './github.testkit'

// The GitHub list's narrows live in the URL (hearsay-tools/squawk#4390): a reload, a copied link
// and Back keep the search text and the labels.

const DATA = {
  ...GITHUB,
  viewerLogin: 'alice',
  issues: [
    { ...ISSUE_142, assignees: ['alice'] },
    { ...ISSUE_139, labels: ['bug'], assignees: ['bob'] },
  ],
}

const listed = () => rows().map((row) => row.dataset['number'])
const query = () => new URL(currentUrl(), 'http://x').searchParams

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ListViewportResizeObserver)
  Element.prototype.scrollIntoView = vi.fn()
  localStorage.clear()
})

afterEach(() => {
  act(() => resetToasts())
  cleanup()
  vi.unstubAllGlobals()
})

describe('GitHub filters in the URL', () => {
  it('applies every narrow a reloaded URL carries and shows it in the controls', async () => {
    stubFetch({ 'GET /api/v1/github?limit=50': () => jsonResponse(DATA) })
    renderAt('/github?q=login&label=bug&label=auth')
    await waitFor(() => expect(listed()).toEqual(['142']))
    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search issues' }).value).toBe('login')
    expect(screen.getByRole('button', { name: 'Labels · 2' })).not.toBeNull()
  })

  it('writes each control to the URL and Clear filters removes them all', async () => {
    stubFetch({ 'GET /api/v1/github?limit=50': () => jsonResponse(DATA) })
    renderAt('/github?filter=assigned')
    fireEvent.click(await screen.findByRole('button', { name: 'Labels' }))
    fireEvent.click(await screen.findByRole('option', { name: 'bug' }))
    await waitFor(() => expect(query().getAll('label')).toEqual(['bug']))
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search issues' }), { target: { value: ' session ' } })
    // bound: the search box writes `q` after its 250 ms pause
    await waitFor(() => expect(query().get('q')).toBe('session'), { timeout: 2000 })
    expect(listed()).toEqual(['142'])
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    // The narrows go; the sidebar filter is the list on screen and stays.
    await waitFor(() => expect(currentUrl()).toBe('/github?filter=assigned'))
    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search issues' }).value).toBe('')
    await waitFor(() => expect(listed()).toEqual(['142']))
  })

  it('replaces the search text when the URL changes from outside the box', async () => {
    stubFetch({ 'GET /api/v1/github?limit=50': () => jsonResponse(DATA) })
    renderAt('/github?q=login')
    await waitFor(() => expect(listed()).toEqual(['142']))
    // The tab hop keeps the route mounted, so only the URL can empty the box.
    fireEvent.click(screen.getByRole('link', { name: /Pull requests ·/ }))
    await waitFor(() => expect(currentUrl()).toBe('/github/prs'))
    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search prs' }).value).toBe('')
    expect(listed()).toEqual(['137'])
  })

  it('carries the narrows into the detail and Back links, and drops them on the tab links', async () => {
    stubFetch({ 'GET /api/v1/github?limit=50': () => jsonResponse(DATA) })
    renderAt('/github?filter=all&label=auth')
    await waitFor(() => expect(listed()).toEqual(['142']))
    const link = rowLink(142)
    expect(link.getAttribute('href'))
      .toBe('/github/issues/142?filter=all&label=auth')
    expect(screen.getByRole('link', { name: /Pull requests ·/ }).getAttribute('href')).toBe('/github/prs')
    fireEvent.click(link)
    await waitFor(() => expect(document.querySelector('[data-slot="gh-back"]')?.getAttribute('href'))
      .toBe('/github?filter=all&label=auth'))
  })

  it('drops a pending search when a panel changes the visible tab on the same address', async () => {
    vi.useFakeTimers()
    try {
      const { result, rerender } = renderHook((preview: boolean) => {
        const params = useGithubFilterParam(preview ? 'prs' : 'issues', preview)
        return { ...useGithubListFilters(params), location: useLocation() }
      }, {
        initialProps: false,
        wrapper: ({ children }) => <MemoryRouter initialEntries={['/github']}>{children}</MemoryRouter>,
      })
      for (const preview of [true, false]) {
        act(() => result.current.setQuery('unfinished'))
        rerender(preview)
        await act(() => vi.advanceTimersByTimeAsync(300))
        expect(result.current.location).toMatchObject({ pathname: '/github', search: '' })
        expect(result.current.query).toBe('')
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops a search write still waiting when the user leaves for the other tab', async () => {
    stubFetch({ 'GET /api/v1/github?limit=50': () => jsonResponse(DATA) })
    renderAt('/github?filter=all')
    await waitFor(() => expect(listed()).toHaveLength(2))
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search issues' }), { target: { value: 'login' } })
    fireEvent.click(screen.getByRole('link', { name: /Pull requests ·/ }))
    await waitFor(() => expect(currentUrl()).toBe('/github/prs'))
    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search prs' }).value).toBe('')
    // Real time on purpose: the test proves the 250 ms search write never lands, so it lets that
    // pause pass in full.
    await act(() => new Promise((resolve) => setTimeout(resolve, 400)))
    expect(currentUrl()).toBe('/github/prs')
  })

  it('drops a search write still waiting when the user goes to the bare list', async () => {
    stubFetch({ 'GET /api/v1/github?limit=50': () => jsonResponse(DATA) })
    renderAt('/github?filter=all')
    await waitFor(() => expect(listed()).toHaveLength(2))
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search issues' }), { target: { value: 'login' } })
    fireEvent.click(screen.getByRole('link', { name: /Issues ·/ }))
    await waitFor(() => expect(currentUrl()).toBe('/github'))
    // Real time on purpose: the test proves the 250 ms search write never lands, so it lets that
    // pause pass in full.
    await act(() => new Promise((resolve) => setTimeout(resolve, 400)))
    expect(currentUrl()).toBe('/github')
  })

  it('keeps the narrows in the URL while GitHub is unavailable', async () => {
    stubFetch({ 'GET /api/v1/github?limit=50': () => jsonResponse({ available: false, reason: 'gh is offline', issues: [], prs: [] }) })
    renderAt('/github?label=bug')
    await screen.findByText('GitHub is unavailable here')
    expect(currentUrl()).toBe('/github?label=bug')
  })

  it.each([
    ['Clear filters', '/github?q=login'],
    ['the last label', '/github?label=bug'],
  ])('keeps an explicit list in the URL after removing %s', async (what, entry) => {
    stubFetch({ 'GET /api/v1/github?limit=50': () => jsonResponse(DATA) })
    renderAt(entry)
    await waitFor(() => expect(listed().length).toBeGreaterThan(0))
    if (what === 'Clear filters') fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    else {
      fireEvent.click(screen.getByRole('button', { name: 'Labels · 1' }))
      fireEvent.click(await screen.findByText('Clear 1 filter'))
    }
    await waitFor(() => expect(currentUrl()).toBe('/github?filter=all'))
    expect(document.querySelector('[data-slot="gh-tabs"]')).not.toBeNull()
  })
})
