// real-clock: fixed timestamps, no assertions about wall-clock age.
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { jsonResponse } from '@/test/fetch-routes'
import {
  closedRows, cockpit, failed, find, frame, note, open, openId, patch, posts, row, SEEN, setUpHangarPage, startCockpit, task, three,
} from './hangar-page.testkit'

setUpHangarPage()

describe.each(['project', 'workspace'] as const)('the unread results of the %s', (name) => {
  it('asks before Mark all read takes a failed result, and marks exactly the results in view', async () => {
    startCockpit(three())
    open(name)
    await note()
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 3' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark 3 results as read?' })
    expect(dialog.textContent).toContain('1 of them failed.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(posts()).toEqual([])
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Mark all read 3' })))
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 3' }))
    // A result that finishes while the question is open is not in the answer.
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Mark all read' }))
    cockpit.tasks = [...cockpit.tasks, task('late', 'Just finished', 12)]
    await waitFor(() => expect(openId()).toBe('late'))
    expect(posts().sort()).toEqual(['bad', 'new', 'old'].map(id => `/p/acme/runs/${id}/read`))
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all read 1' }))
    await screen.findByRole('region', { name: 'No unread results' })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('keeps the focus on Mark all read while the marks are on their way, and takes no second press', async () => {
    startCockpit(three())
    open(name)
    await note()
    const answers: (() => void)[] = []
    cockpit.gate = url => new Promise(resolve => answers.push(() => resolve(jsonResponse({ error: 'Not now' }, url.includes('/bad/') ? 409 : 200))))
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 3' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Mark all read' }))
    await waitFor(() => expect(answers).toHaveLength(3))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    const all = screen.getByRole('button', { name: 'Mark all read 3' })
    expect(document.activeElement).toBe(all)
    expect([all.getAttribute('aria-disabled'), all.getAttribute('aria-busy')]).toEqual(['true', 'true'])
    fireEvent.click(all)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await act(async () => answers.forEach(answer => answer()))
    expect(await screen.findByText(/Mark all read failed/)).toBeTruthy()
    const left = await screen.findByRole('button', { name: 'Mark all read 1' })
    expect(document.activeElement).toBe(left)
    expect(left.getAttribute('aria-disabled')).toBe('false')
    expect(posts()).toHaveLength(3)
  })

  it('sends at most four read marks at a time and marks every result', async () => {
    startCockpit(Array.from({ length: 11 }, (_, index) => task(`t${index}`, `Task ${index}`, index + 1)))
    open(name)
    await waitFor(() => expect(closedRows()).toHaveLength(10))
    const waiting: (() => void)[] = []
    let most = 0
    cockpit.gate = () => new Promise(resolve => {
      waiting.push(() => resolve(jsonResponse({})))
      most = Math.max(most, waiting.length)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 11' }))
    await waitFor(() => expect(waiting).toHaveLength(4))
    while (posts().length < 11 || waiting.length > 0) {
      const sent = posts().length
      await act(async () => waiting.shift()?.())
      if (sent < 11) await waitFor(() => expect(posts()).toHaveLength(sent + 1))
    }
    expect(most).toBe(4)
    expect(new Set(posts()).size).toBe(11)
    await waitFor(() => expect(frame()).toBeNull())
    expect(cockpit.tasks.every(item => item.seenAt === SEEN)).toBe(true)
  })

  it.each(['results', 'archive'])('marks no new failure of a task that finished again while its read mark waited on %s', async view => {
    startCockpit(Array.from({ length: 6 }, (_, index) => task(`t${index}`, `Task ${index}`, index + 1)))
    const page = open(name)
    await waitFor(() => expect(closedRows()).toHaveLength(5))
    const waiting: (() => void)[] = []
    cockpit.gate = () => new Promise(resolve => { waiting.push(() => resolve(jsonResponse({}))) })
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 6' }))
    await waitFor(() => expect(waiting).toHaveLength(4))
    if (view === 'archive') {
      fireEvent.click(document.querySelector('[data-slot="hangar-view-link"][data-view="archived"]')!)
      await waitFor(() => expect(frame()).toBeNull())
    }
    patch('t0', undefined, { status: RUN_STATUS.failed, error: 'Failed again', finishedAt: '2026-12-27T12:00:00.000Z' })
    await page.refresh()
    if (view === 'results') await waitFor(() => expect(row('t0').textContent).toContain('Failed again'))
    else await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('1 failed result'))
    cockpit.gate = undefined
    await act(async () => waiting.forEach(answer => answer()))
    await waitFor(() => expect(find('t1')?.seenAt).toBe(SEEN))
    expect(posts()).toHaveLength(5)
    if (view === 'archive') fireEvent.click(document.querySelector('[data-slot="hangar-view-link"][data-view="active"]')!)
    await screen.findByRole('button', { name: 'Mark all read 1' })
    expect(find('t0')?.seenAt).toBeUndefined()
    expect(screen.queryByText(/Mark all read failed/)).toBeNull()
    expect(screen.getByText(/Not marked as read: Task 0: This result is no longer unread\./)).toBeTruthy()
  })

  it('does not say that the other results are read when one of them finished again', async () => {
    startCockpit(Array.from({ length: 6 }, (_, index) => task(`t${index}`, `Task ${index}`, index + 1)))
    const page = open(name)
    await waitFor(() => expect(closedRows()).toHaveLength(5))
    const waiting: (() => void)[] = []
    cockpit.gate = url => new Promise(resolve => { waiting.push(() => resolve(jsonResponse({ error: 'Not now' }, url.includes('/t5/') ? 409 : 200))) })
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 6' }))
    await waitFor(() => expect(waiting).toHaveLength(4))
    patch('t0', undefined, { finishedAt: '2026-12-27T12:00:00.000Z' })
    await page.refresh()
    await waitFor(() => expect(row('t0').querySelector('time')?.getAttribute('datetime')).toBe('2026-12-27T12:00:00.000Z'))
    cockpit.gate = undefined
    await act(async () => waiting.forEach(answer => answer()))
    expect((await screen.findByText(/Mark all read failed/)).textContent).not.toContain('The other results are read')
    expect(find('t0')?.seenAt).toBeUndefined()
  })

  it('closes the question when no result is left, and does not open it again for a new one', async () => {
    startCockpit(three())
    const page = open(name)
    await note()
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 3' }))
    await screen.findByRole('alertdialog')
    cockpit.tasks = cockpit.tasks.map(item => ({ ...item, seenAt: SEEN }))
    await page.refresh()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    cockpit.tasks = [...cockpit.tasks, failed({ id: 'late', finishedAt: '2026-12-27T12:00:00.000Z' })]
    await page.refresh()
    await screen.findByRole('button', { name: 'Mark all read 1' })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('marks no result that finished again while the question was open', async () => {
    startCockpit(three())
    const page = open(name)
    await note()
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 3' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark 3 results as read?' })
    patch('old', undefined, { status: RUN_STATUS.failed, error: 'Failed again', finishedAt: '2026-12-27T12:00:00.000Z' })
    cockpit.tasks = [...cockpit.tasks, task('late', 'Just finished', 12)]
    await page.refresh()
    await waitFor(() => expect(row('late')).toBeTruthy())
    expect(dialog.textContent).toContain('Mark 3 results as read?1 of them failed.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Mark all read' }))
    await screen.findByRole('button', { name: 'Mark all read 2' })
    expect(posts().sort()).toEqual(['bad', 'new'].map(id => `/p/acme/runs/${id}/read`))
  })
})
