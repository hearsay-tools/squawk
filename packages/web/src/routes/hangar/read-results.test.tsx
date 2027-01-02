// real-clock: fixed timestamps, no assertions about wall-clock age.
import { cardPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { observedResult } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { hasUnsentInput } from '@/lib/version-reload'
import { jsonResponse } from '@/test/fetch-routes'
import { makeHostRunsIndexState } from '@/test/multi-host.testkit'
import {
  api, archiveRead, bulkAnswer, button, closedRows, cockpit, failed, find, frame, hold, note, open, openId, openMenu, patch, places, posts, readRow,
  readRows, row, SEEN, setUpHangarPage, startCockpit, task, three,
} from './hangar-page.testkit'

setUpHangarPage()

describe.each(['project', 'workspace'] as const)('the unread results of the %s', (name) => {
  it('lists pinned results first, then newest finish, including cancelled but not Tower decisions', async () => {
    startCockpit([
      task('cancel', 'Stopped', 10, { status: RUN_STATUS.cancelled }),
      failed({ seenAt: SEEN }), task('pin', 'Pinned task', 6, { seenAt: SEEN, pinned: true }),
      task('newest', 'Newest task', 11, { seenAt: SEEN }),
      task('decide', 'On Tower', 12, { seenAt: SEEN, cards: [{
        id: '00000000-0000-4000-8000-000000000001', title: 'Choose', kind: 'manual', authority: 'supervisor', blocking: true,
        phase: cardPhaseSchema.enum.open, createdAt: SEEN, updatedAt: SEEN, createdByRunId: 'decide', notify: 'while-open', payload: {},
      }] }),
    ])
    open(name)
    await waitFor(() => expect(readRows().map(item => item.dataset.runId)).toEqual(['pin', 'newest', 'cancel', 'bad']))
    expect(screen.queryByRole('table')).toBeNull()
    expect(within(readRow('bad')).getByRole('img', { name: 'Failed' })).toBeTruthy()
    expect(within(readRow('bad')).getByRole('link', { name: /Failed\s*Migrate the table.*Type check failed/ })).toBeTruthy()
    expect(within(readRow('pin')).getByRole('link', { name: /Finished\s*Pinned\s*Pinned task/ })).toBeTruthy()
    const stopped = within(readRow('cancel'))
    expect(stopped.getByRole('img', { name: 'Cancelled' })).toBeTruthy()
    expect(stopped.getByRole('link', { name: /Cancelled\s*Stopped/ }).getAttribute('href')).toBe('/p/acme/tasks/cancel')
    expect(stopped.getByRole('link').contains(stopped.getByRole('button'))).toBe(false)
    const menu = await openMenu('cancel')
    expect(menu.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Pin', 'Archive'])
  })

  it('waits for a tap before opening a row menu so a swipe can start on the trigger', async () => {
    startCockpit([failed({ seenAt: SEEN })])
    open(name)
    const trigger = await screen.findByRole('button', { name: 'Actions for Migrate the table' })
    fireEvent.pointerDown(trigger, { pointerType: 'touch', button: 0, ctrlKey: false })
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.click(trigger)
    expect(await screen.findByRole('menuitem', { name: 'Mark unread' })).toBeTruthy()
  })

  it('keeps the pin trigger focusable and leaves other menus working while the request runs', async () => {
    startCockpit([failed({ seenAt: SEEN }), task('next', 'Checkout', 8, { seenAt: SEEN })])
    open(name)
    await waitFor(() => expect(readRow('bad')).toBeTruthy())
    const done = hold(/runs\/bad\/pin$/)
    fireEvent.click((await openMenu('bad')).getByRole('menuitem', { name: 'Pin' }))
    await waitFor(() => expect(posts()).toHaveLength(1))
    const trigger = within(readRow('bad')).getByRole('button')
    expect(trigger.matches(':disabled')).toBe(false)
    expect(trigger.getAttribute('aria-disabled')).toBe('true')
    expect((await openMenu('next')).getByRole('menuitem', { name: 'Archive' }).matches('[data-disabled]')).toBe(false)
    await done()
  })

  it.each(['Mark unread', 'Archive'])('moves focus to the next task link after %s removes its row', async action => {
    startCockpit([failed({ seenAt: SEEN }), task('next', 'Checkout', 8, { seenAt: SEEN })])
    open(name)
    await waitFor(() => expect(readRow('bad')).toBeTruthy())
    fireEvent.click((await openMenu('bad')).getByRole('menuitem', { name: action }))
    await waitFor(() => expect(readRow('bad')).toBeUndefined())
    await waitFor(() => expect(document.activeElement).toBe(within(readRow('next')).getByRole('link')))
  })

  it.each(['Pin', 'Mark unread', 'Archive'])('names the task when %s fails after leaving the page', async label => {
    startCockpit([failed({ seenAt: SEEN })])
    const page = open(name)
    await waitFor(() => expect(readRow('bad')).toBeTruthy())
    const done = hold(/runs\/bad\//)
    fireEvent.click((await openMenu('bad')).getByRole('menuitem', { name: label }))
    await waitFor(() => expect(posts()).toHaveLength(1))
    page.leave()
    await done(jsonResponse({ error: 'Write refused' }, 409))
    expect((await screen.findByText(/Write refused/)).textContent).toContain('Migrate the table')
  })

  it.each([true, false])('brings back a read result with its pin (%s) after the user opened another project', async pinned => {
    startCockpit([failed({ seenAt: SEEN, pinned }), task('next', 'Checkout', 8, { seenAt: SEEN })])
    const page = open(name)
    await archiveRead('bad')
    expect(await screen.findByText('Archived "Migrate the table"')).toBeTruthy()
    expect(find('bad')).toMatchObject({ archived: true, pinned: false })
    page.leave('other')
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(find('bad')).toMatchObject({ archived: false, pinned }))
    expect(posts()).toEqual(['archive', 'archive'].map(action => `/p/acme/runs/bad/${action}`))
    page.back()
    await waitFor(() => expect(places('bad')).toBe(1))
    expect(document.querySelectorAll('[data-slot="toast"][data-state="open"]')).toHaveLength(0)
  })

  it.each([
    ['fails', () => { cockpit.gate = () => jsonResponse({ error: 'Write refused' }, 500) }, /Migrate the table: .*Write refused/],
    ['names an older finish', () => { patch('bad', undefined, { error: 'Failed again', resultId: 'second' }) }, /Migrate the table: .*The task has a newer result/],
  ] as const)('offers no Undo when Archive of a read result %s', async (_how, refuse, message) => {
    startCockpit([failed({ seenAt: SEEN })])
    open(name)
    await waitFor(() => expect(readRow('bad')).toBeTruthy())
    refuse()
    await archiveRead('bad')
    expect(await screen.findByText(message)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
    expect(screen.queryByText(/^Archived/)).toBeNull()
    expect(find('bad')?.archived).toBe(false)
  })

  it('offers no Undo for a read result when the answer names no archive', async () => {
    startCockpit([failed({ seenAt: SEEN })])
    open(name)
    await waitFor(() => expect(readRow('bad')).toBeTruthy())
    api.prepend({ method: 'POST', path: /\/runs\/bad\/archive$/, respond: () => patch('bad', undefined, { archived: true }) })
    await archiveRead('bad')
    expect(await screen.findByText('Archived "Migrate the table"')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
  })

  it('leaves a read result that was restored, unpinned and archived again later', async () => {
    startCockpit([failed({ seenAt: SEEN, pinned: true })])
    open(name)
    await archiveRead('bad')
    const undo = await screen.findByRole('button', { name: 'Undo' })
    patch('bad', undefined, { archived: true, pinned: false, archiveReceipt: { id: 'later' } })
    fireEvent.click(undo)
    const refused = await screen.findByText('Migrate the table: The task was archived again later.')
    expect(within(refused.closest<HTMLElement>('[data-slot="toast"]')!).queryByRole('button', { name: 'Undo' })).toBeNull()
    expect(find('bad')).toMatchObject({ archived: true, pinned: false, archiveReceipt: { id: 'later' } })
  })

  it('treats a result marked unread after Mark all read as unread even when the finish did not change', async () => {
    startCockpit([task('old', 'Health', 9)])
    const page = open(name)
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all read 1' }))
    await screen.findByRole('region', { name: 'No unread results' })
    fireEvent.click((await openMenu('old')).getByRole('menuitem', { name: 'Mark unread' }))
    await waitFor(() => expect(openId()).toBe('old'))
    cockpit.tasks.push(task('new', 'Checkout', 10))
    await page.refresh()
    await waitFor(() => expect(row('new')).toBeTruthy())
    patch('old', undefined, { seenAt: SEEN })
    await page.refresh()
    expect(await screen.findByText('This result is no longer unread.')).toBeTruthy()
    expect(button('Next')).toBeTruthy()
  })

  it('moves a read result to unread without replacing the open frame, text or focus', async () => {
    startCockpit([failed(), failed({ id: 'later', title: 'Later failure', finishedAt: SEEN, seenAt: SEEN })])
    open(name)
    const field = await note()
    fireEvent.change(field, { target: { value: 'Save this note' } })
    const menu = await openMenu('later')
    const done = hold(/later\/unread$/)
    fireEvent.click(menu.getByRole('menuitem', { name: 'Mark unread' }))
    await waitFor(() => expect(posts()).toEqual(['/p/acme/runs/later/unread']))
    field.focus()
    await done()
    await waitFor(() => expect(row('later')).toBeTruthy())
    expect(places('later')).toBe(1)
    expect(find('later')?.finishedAt).toBe(SEEN)
    expect(openId()).toBe('bad')
    expect(await note()).toBe(field)
    expect(field.value).toBe('Save this note')
    expect(document.activeElement).toBe(field)
  })

  it('archives only matching read roots, not workers, and keeps the heading count of the bar', async () => {
    const parent = '74c3c0d8-cf52-4229-9af0-40163bd57590'
    const child = '4b2d1366-bf60-4de5-8e10-5127ca0514c5'
    const worker = task(child, 'Checkout worker', 9, { delegation: {
      role: 'worker', parentRunId: parent, permissions: [],
      workspace: { kind: 'shared', ownerRunId: child, hostRunId: parent, resourceId: child, path: '.', baselineSha: 'a'.repeat(40) },
    } })
    startCockpit([...three(), worker, task(parent, 'Checkout parent', 8, { seenAt: SEEN }), task('hidden', 'Other task', 7, { seenAt: SEEN })])
    open(name)
    await note()
    const heading = () => screen.getByRole('heading', { level: 1 }).textContent
    expect(heading()).toBe('1 failed result to read')
    fireEvent.change(screen.getByRole('textbox', { name: /^Search/ }), { target: { value: 'checkout' } })
    await waitFor(() => expect(openId()).toBe('new'))
    expect(heading()).toBe('1 failed result to read')
    expect(places(child)).toBe(0)
    cockpit.gate = () => bulkAnswer([parent])
    fireEvent.click(screen.getByRole('button', { name: 'Archive read results 1' }))
    await screen.findByRole('button', { name: 'Undo' })
    expect(api.requests.filter(r => r.method === 'POST').map(r => r.body)).toEqual([{ results: [{ id: parent, expectedResult: observedResult(find(parent)!) }] }])
    expect(screen.getByText('Archived 1 task')).toBeTruthy()
    expect(heading()).toBe('1 failed result to read')
  })

  it('Undo after leaving takes back only the returned archives, each by its receipt', async () => {
    startCockpit(['one', 'two', 'skipped'].map(id => task(id, id, 8, { seenAt: SEEN })))
    const page = open(name)
    cockpit.gate = () => {
      for (const id of ['one', 'two']) patch(id, undefined, { archived: true, archiveReceipt: { id: `receipt-of-${id}`, ...(id === 'two' ? { pinned: true } : {}) } })
      return bulkAnswer(['one', 'two'], [{ id: 'skipped', reason: 'The task has a newer result.' }])
    }
    fireEvent.click(await screen.findByRole('button', { name: 'Archive read results 3' }))
    const undo = await screen.findByRole('button', { name: 'Undo' })
    expect(screen.getByText(/Archived 2 tasks/).textContent).toBe('Archived 2 tasks\nNot archived:\nskipped: The task has a newer result.')
    expect(places('skipped')).toBe(1)
    page.leave()
    cockpit.gate = undefined
    fireEvent.click(undo)
    await waitFor(() => expect(posts()).toHaveLength(3))
    expect(posts().slice(1).sort()).toEqual(['/p/acme/runs/one/archive', '/p/acme/runs/two/archive'])
    expect(find('two')?.pinned).toBe(true)
  })

  it('reads the list again after losing an archive response and never offers a guessed Undo', async () => {
    startCockpit([task('lost', 'Lost answer', 8, { seenAt: SEEN })])
    open(name)
    cockpit.gate = () => {
      patch('lost', undefined, { archived: true })
      return jsonResponse({ error: 'Response lost' }, 503)
    }
    fireEvent.click(await screen.findByRole('button', { name: 'Archive read results 1' }))
    const notice = await screen.findByText(/Response lost/)
    await waitFor(() => expect(places('lost')).toBe(0))
    expect(notice.textContent).not.toContain('No results archived')
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
  })

  it('retries a refused bulk Undo only for the task still missing and restores its pin', async () => {
    startCockpit(['one', 'two'].map(id => task(id, id, 8, { seenAt: SEEN, pinned: id === 'two' })))
    open(name)
    cockpit.gate = () => {
      for (const id of ['one', 'two']) patch(id, undefined, { archived: true, pinned: false, archiveReceipt: { id: `receipt-of-${id}`, ...(id === 'two' ? { pinned: true } : {}) } })
      return bulkAnswer(['one', 'two'])
    }
    fireEvent.click(await screen.findByRole('button', { name: 'Archive read results 2' }))
    const undo = await screen.findByRole('button', { name: 'Undo' })
    cockpit.gate = url => url.endsWith('/two/archive') ? jsonResponse({ error: 'Not now' }, 409) : undefined
    fireEvent.click(undo)
    const failure = (await screen.findByText(/Not now/)).closest<HTMLElement>('[data-slot="toast"]')!
    await waitFor(() => expect(places('one')).toBe(1))
    expect(places('two')).toBe(0)
    cockpit.gate = undefined
    fireEvent.click(within(failure).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(places('two')).toBe(1))
    expect(posts().slice(1)).toEqual(['one/archive', 'two/archive', 'two/archive'].map(path => `/p/acme/runs/${path}`))
    expect(find('two')?.pinned).toBe(true)
  })

  it('leaves the unsent note of a result read elsewhere in its frame through bulk archive and Undo', async () => {
    startCockpit([failed()])
    const page = open(name)
    fireEvent.change(await note(), { target: { value: 'Keep this text' } })
    patch('bad', undefined, { seenAt: SEEN })
    await page.refresh()
    const unsent = await screen.findByLabelText<HTMLTextAreaElement>('Unsent note')
    cockpit.gate = () => {
      patch('bad', undefined, { archived: true, archiveReceipt: { id: 'receipt-of-bad' } })
      return bulkAnswer(['bad'])
    }
    fireEvent.click(screen.getByRole('button', { name: 'Archive read results 1' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Archive read results/ })).toBeNull())
    expect(unsent.value).toBe('Keep this text')
    cockpit.gate = undefined
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await screen.findByRole('button', { name: 'Archive read results 1' })
    expect(screen.getByLabelText('Unsent note')).toBe(unsent)
    expect(unsent.value).toBe('Keep this text')
    expect(hasUnsentInput()).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(hasUnsentInput()).toBe(false)
  })
})

describe('Archive and Undo on All projects when two hosts have the same project and task ids', () => {
  const HOSTS = [undefined, 'lab'] as const
  it.each(HOSTS.flatMap(owner => (['read', 'unread'] as const).flatMap(state => [true, false].map(pinned => ({ owner, state, pinned })))))(
    'changes only the $state task of $owner (pinned: $pinned)', async ({ owner, state, pinned }) => {
      cockpit.host = makeHostRunsIndexState('lab', { label: 'Lab' })
      const seen = state === 'read' ? { seenAt: SEEN } : {}
      startCockpit(HOSTS.map(hostId => failed({ ...seen, pinned, title: `On ${hostId ?? 'here'}`, ...(hostId ? { hostId } : {}) })))
      const page = open('workspace')
      const title = `On ${owner ?? 'here'}`
      if (state === 'read') {
        const trigger = await screen.findByRole('button', { name: `Actions for ${title}` })
        fireEvent.keyDown(trigger, { key: 'Enter' })
        fireEvent.click(await screen.findByRole('menuitem', { name: 'Archive' }))
      } else {
        await note()
        const closed = closedRows().find(item => item.textContent?.includes(title))
        if (closed) fireEvent.click(closed)
        await waitFor(() => expect(frame()?.textContent).toContain(title))
        await waitFor(() => expect(button('Archive').matches(':disabled')).toBe(false))
        fireEvent.click(button('Archive'))
      }
      expect(await screen.findByText(`Archived "${title}"`)).toBeTruthy()
      const other = owner ? undefined : 'lab'
      expect(find('bad', owner)).toMatchObject({ archived: true, pinned: false })
      page.leave('other')
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
      await waitFor(() => expect(find('bad', owner)).toMatchObject({ archived: false, pinned }))
      const path = `${owner ? '/api/v1/hosts/lab' : ''}/api/v1/p/acme/runs/bad/archive`
      expect(api.requests.filter(({ method }) => method === 'POST').map(({ url }) => url)).toEqual([path, path])
      expect(find('bad', other)).toMatchObject({ archived: false, pinned })
      page.back()
      await waitFor(() => expect(places('bad')).toBe(2))
    })
})

it.each([
  ['Mark unread', 'trigger'], ['Archive', 'trigger'], ['Archive', 'search'], ['Archive', 'neighbour'],
])('after a refused %s in the workspace leaves focus on the %s', async (action, target) => {
  startCockpit([failed({ seenAt: SEEN }), task('next', 'Checkout', 8, { seenAt: SEEN }), task('last', 'Keep', 7, { seenAt: SEEN })])
  open('workspace')
  const trigger = await screen.findByRole('button', { name: 'Actions for Migrate the table' })
  trigger.focus()
  const done = hold(/runs\/bad\//)
  fireEvent.click((await openMenu('bad')).getByRole('menuitem', { name: action }))
  await waitFor(() => expect(readRow('bad')).toBeUndefined())
  expect(trigger.isConnected).toBe(false)
  const search = screen.getByRole('textbox', { name: /^Search/ })
  if (target === 'search') search.focus()
  if (target === 'neighbour') {
    fireEvent.change(search, { target: { value: 'Checkout' } })
    await waitFor(() => expect(readRow('last')).toBeUndefined())
  }
  await done(jsonResponse({ error: 'Write refused' }, 409))
  await screen.findByText(/Write refused/)
  if (target === 'neighbour') {
    await waitFor(() => expect(document.activeElement === within(readRow('next')).getByRole('link')).toBe(true))
    expect(readRow('bad')).toBeUndefined()
    return
  }
  const restored = await screen.findByRole('button', { name: 'Actions for Migrate the table' })
  await waitFor(() => expect(document.activeElement === (target === 'search' ? search : restored)).toBe(true))
})
