import { act, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { queryKeys } from '@/api/queries'
import { ListViewportResizeObserver } from './github-geometry.testkit'
import { GITHUB, PR_137, jsonResponse, renderAt, rowLink, rows, stubFetch } from './github.testkit'

beforeEach(() => { vi.stubGlobal('ResizeObserver', ListViewportResizeObserver) })
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const prs = Array.from({ length: 101 }, (_, index) => {
  const number = 101 - index
  return { ...PR_137, checks: null, number, url: `https://github.com/acme/demo/pull/${number}` }
})
const batch = (numbers: number[]) => `GET /api/v1/github/ref-status?prs=${encodeURIComponent(numbers.join(','))}`
const state = (number: number) => rowLink(number)?.querySelector('[data-slot="gh-row-status"]')?.textContent
const actions = (number: number) => rowLink(number).parentElement!.querySelector('[data-slot="gh-row-actions"]')!
const answer = (statuses: Record<number, string>, conflicts: number[] = []) =>
  jsonResponse({ available: true, prs: statuses, issues: {}, conflicts, recheckAfterMs: null })

it('reads 101 open PRs in two batches and keeps known states while a changed batch loads', async () => {
  const first = prs.slice(0, 50)
  const key = (n: number) => batch(prs.slice(0, n).map(pr => pr.number).reverse())
  let finish!: (response: Response) => void
  const next = new Promise<Response>(resolve => { finish = resolve })
  const sent = stubFetch({
    'GET /api/v1/github?limit=50': () => jsonResponse({ ...GITHUB, prs: first }),
    [key(50)]: () => answer({ 101: 'review-required' }),
    [key(100)]: () => next,
    [batch([1])]: () => answer({ 1: 'checks-failing' }),
  })
  const client = renderAt('/github/prs')
  await waitFor(() => expect(state(101)).toBe('Waiting for review'))
  act(() => {
    client.setQueryData(queryKeys.githubPages(50), {
      pages: [first, prs.slice(50, 100), prs.slice(100)].map(page => ({ ...GITHUB, issues: [], prs: page })),
      pageParams: [{}, { prsCursor: 'second' }, { prsCursor: 'third' }],
    })
  })
  await waitFor(() => expect(state(1)).toBe('Checks failing'))
  expect(state(101)).toBe('Waiting for review')
  expect(actions(1).textContent).toBe('Start task')
  finish(answer({ 101: 'ready' }))
  await waitFor(() => expect(state(101)).toBe('Ready to merge'))
  expect(sent.filter(r => r.path.includes('/ref-status')).map(r => `GET ${r.path}`)).toEqual([key(50), key(100), batch([1])])
  expect(rows().map(row => Number(row.dataset.number))).toEqual(prs.map(pr => pr.number))
})

it('keeps conflict beside the state, never guesses a state and refreshes the batch', async () => {
  const page = { ...GITHUB, prs: prs.slice(-3) }
  const sent = stubFetch({
    'GET /api/v1/github?limit=50': () => jsonResponse(page),
    'GET /api/v1/github?limit=50&refresh=1': () => jsonResponse(page),
    [batch([1, 2, 3])]: () => answer({ 3: 'ready', 2: 'changes-requested' }, [3]),
    'GET /api/v1/github/ref-status?refresh=1&prs=1%2C2%2C3': () => answer({ 3: 'checks-pending' }),
  })
  renderAt('/github/prs')
  await waitFor(() => expect(state(3)).toBe('Ready to merge'))
  expect(rowLink(3).textContent).toContain('Merge conflicts')
  expect(actions(3).textContent).toBe('Start task')
  expect(state(2)).toBe('Changes requested')
  expect(state(1)).toBeUndefined()
  for (const n of [1, 2]) expect(actions(n).textContent).toBe('Review')
  fireEvent.click(document.querySelector('[data-slot="gh-refresh"]')!)
  const reads = () => sent.filter(r => r.path.includes('/ref-status')).map(r => `GET ${r.path}`)
  await waitFor(() => expect(reads()).toHaveLength(2))
  expect(reads()).toEqual([batch([1, 2, 3]), 'GET /api/v1/github/ref-status?refresh=1&prs=1%2C2%2C3'])
  await waitFor(() => expect(state(3)).toBe('Checks running'))
  expect(rowLink(3).textContent).not.toContain('Merge conflicts')
  expect(actions(3).textContent).toBe('Review')
  expect(state(2)).toBeUndefined()
})

it.each(['poll', 'retry'])('forces just the first status read on Refresh, not its %s', async mode => {
  const page = { ...GITHUB, prs: prs.slice(-1) }
  const normal = batch([1])
  const forced = 'GET /api/v1/github/ref-status?refresh=1&prs=1'
  const sent = stubFetch({
    'GET /api/v1/github?limit=50': () => jsonResponse(page),
    'GET /api/v1/github?limit=50&refresh=1': () => jsonResponse(page),
    [normal]: () => answer({ 1: 'ready' }),
    [forced]: () => mode === 'retry' ? jsonResponse({ error: 'offline' }, 503) : jsonResponse({
      available: true, prs: { 1: 'checks-pending' }, issues: {}, recheckAfterMs: null,
      sync: { status: 'refreshing', pollAfterMs: 1_000 },
    }),
  })
  renderAt('/github/prs')
  await waitFor(() => expect(state(1)).toBe('Ready to merge'))
  vi.useFakeTimers()
  try {
    fireEvent.click(document.querySelector('[data-slot="gh-refresh"]')!)
    await act(() => vi.advanceTimersByTimeAsync(10))
    await act(() => vi.advanceTimersByTimeAsync(1_100))
    expect(sent.filter(r => r.path.includes('/ref-status')).map(r => `GET ${r.path}`)).toEqual([normal, forced, normal])
  } finally {
    vi.useRealTimers()
  }
})
