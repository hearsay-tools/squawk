// real-clock: fixed timestamps, no assertions about wall-clock age.
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { hasUnsentInput } from '@/lib/version-reload'
import { jsonResponse } from '@/test/fetch-routes'
import { makeHostRunsIndexState } from '@/test/multi-host.testkit'
import {
  api, button, closedRows, cockpit, failed, find, focused, frame, hold, note, open, openId, patch, places, posts, press, row, SEEN, setUpHangarPage,
  startCockpit, task, three,
} from './hangar-page.testkit'

setUpHangarPage()

describe.each(['project', 'workspace'] as const)('the unread results of the %s', (name) => {
  it.each([
    ['Mark read', '/p/acme/runs/bad/read'], ['Archive', '/p/acme/runs/bad/archive'], ['Retry', '/p/acme/runs/bad/continue'],
  ])('%s takes the open result away, opens the next one and gives it the focus', async (action, path) => {
    startCockpit(three())
    open(name)
    await note()
    const control = button(action)
    await waitFor(() => expect(control.matches(':disabled')).toBe(false))
    control.focus()
    fireEvent.click(control)
    await waitFor(() => expect(openId()).toBe('new'))
    expect(posts()).toEqual([path])
    await waitFor(() => expect(focused()).toBe('hangar-focus'))
    await waitFor(() => expect(closedRows().map(item => item.dataset.runId)).toEqual(['old']))
    expect(places('bad')).toBe(action === 'Mark read' ? 1 : 0)
  })

  it('has the result in exactly one place until the list says that it is read', async () => {
    startCockpit(three())
    open(name)
    await note()
    const counts = new Set<number>()
    const watch = new MutationObserver(() => counts.add(places('bad')))
    watch.observe(document.body, { subtree: true, childList: true, attributes: true })
    const answer = hold(/bad\/read$/)
    fireEvent.click(button('Mark read'))
    expect(openId()).toBe('bad')
    await answer()
    await waitFor(() => expect(row('bad')).toBeUndefined())
    await waitFor(() => expect(places('bad')).toBe(1))
    watch.disconnect()
    expect([...counts]).toEqual([1])
  })

  it('keeps the result, its text and the reason when the server refuses', async () => {
    startCockpit(three())
    open(name)
    fireEvent.change(await note(), { target: { value: 'Try the other table' } })
    cockpit.gate = () => jsonResponse({ error: 'Not now' }, 409)
    for (const action of ['Mark read', 'Archive', 'Retry']) {
      await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
      fireEvent.click(button(action))
      expect((await within(frame()!).findByRole('alert')).textContent).toContain('Not now')
    }
    expect(openId()).toBe('bad')
    expect((await note()).value).toBe('Try the other table')
  })

  it('archives with E, once, and Undo brings back the result, its pin and its text', async () => {
    startCockpit([failed({ pinned: true }), ...three().slice(1)])
    open(name)
    fireEvent.change(await note(), { target: { value: 'Keep this' } })
    press('e')
    press('e', { repeat: true })
    await waitFor(() => expect(openId()).toBe('new'))
    expect(await screen.findByText('Archived "Migrate the table"')).toBeTruthy()
    await waitFor(() => expect(row('bad')).toBeUndefined())
    expect(hasUnsentInput()).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(row('bad')).toBeTruthy())
    expect(posts()).toEqual(['archive', 'archive'].map(action => `/p/acme/runs/bad/${action}`))
    expect(find('bad')).toMatchObject({ archived: false, pinned: true })
    expect(openId()).toBe('new')
    fireEvent.click(row('bad'))
    expect((await note()).value).toBe('Keep this')
  })

  it.each(['Mark read', 'Archive', 'Retry'])('%s of a result that is not the newest changes nothing, says why and keeps the text', async (action) => {
    startCockpit(three())
    open(name)
    fireEvent.change(await note(), { target: { value: 'Keep this' } })
    await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
    // The page has not read the second failure yet. It came at the same time as the first.
    patch('bad', undefined, { error: 'Failed again', resultId: 'second' })
    button(action).focus()
    fireEvent.click(button(action))
    const reason = await screen.findByText(/Migrate the table: The task has a newer result\./)
    expect(reason.closest('[role="alert"]')).toBeTruthy()
    expect((await screen.findByLabelText<HTMLTextAreaElement>('Unsent note')).value).toBe('Keep this')
    expect(find('bad')).toMatchObject({ status: RUN_STATUS.failed, archived: false })
    expect(find('bad')?.seenAt).toBeUndefined()
    // It never tries the newer result by itself. The user has to open that one.
    expect(posts()).toHaveLength(1)
    await waitFor(() => expect(row('bad')?.textContent).toContain('Failed again'))
    // The pressed button is gone with the old result.
    expect(focused()).toBe('hangar-focus')
    fireEvent.click(row('bad'))
    await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
    fireEvent.click(button(action))
    await waitFor(() => expect(posts()).toHaveLength(2))
    expect(find('bad')).toMatchObject({ 'Mark read': { seenAt: SEEN }, Archive: { archived: true }, Retry: { status: RUN_STATUS.running } }[action]!)
  })

  it('Undo leaves a task that was archived again later, and says so', async () => {
    startCockpit(three())
    open(name)
    await note()
    press('e')
    const undo = await screen.findByRole('button', { name: 'Undo' })
    patch('bad', undefined, { archiveReceipt: { id: 'later' } })
    fireEvent.click(undo)
    const refused = await screen.findByText('Migrate the table: The task was archived again later.')
    expect(find('bad')?.archived).toBe(true)
    expect(within(refused.closest<HTMLElement>('[data-slot="toast"]')!).queryByRole('button', { name: 'Undo' })).toBeNull()
  })

  it('takes E in the note as a letter', async () => {
    startCockpit(three())
    open(name)
    fireEvent.keyDown(await note(), { key: 'e' })
    expect(posts()).toEqual([])
  })

  it('names the task when Undo is refused after the user left the page', async () => {
    startCockpit(three())
    const page = open(name)
    await note()
    press('e')
    const undo = await screen.findByRole('button', { name: 'Undo' })
    page.leave()
    cockpit.gate = () => jsonResponse({ error: 'Not now' }, 409)
    fireEvent.click(undo)
    expect(await screen.findByText(/Migrate the table: .*Not now/)).toBeTruthy()
  })

  it.each(['Mark read', 'Archive', 'Retry'])('sends a slow %s once, and its late refusal keeps the text and the open result', async (action) => {
    startCockpit(three())
    open(name)
    fireEvent.change(await note(), { target: { value: 'Keep this' } })
    const answer = hold(/\/bad\//)
    await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
    fireEvent.click(button(action))
    press('e')
    await waitFor(() => expect(button(action).matches(':disabled')).toBe(true))
    fireEvent.click(button(action))
    press('j')
    expect(openId()).toBe('new')
    await answer(jsonResponse({ error: 'Not now' }, 409))
    expect(await screen.findByText(/Migrate the table: .*Not now/)).toBeTruthy()
    expect(openId()).toBe('new')
    expect(posts()).toHaveLength(1)
    fireEvent.click(row('bad'))
    expect((await note()).value).toBe('Keep this')
  })

  it.each(['Mark read', 'Archive', 'Retry'])('keeps the text of a slow %s that is refused for a newer result after the user went on', async (action) => {
    startCockpit(three())
    const page = open(name)
    fireEvent.change(await note(), { target: { value: 'Keep this' } })
    const answer = hold(/\/bad\//)
    await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
    fireEvent.click(button(action))
    press('j')
    expect(openId()).toBe('new')
    patch('bad', undefined, { error: 'Failed again', resultId: 'second' })
    await answer(jsonResponse({ code: 'stale_result', error: 'The task has a newer result.' }, 409))
    await page.refresh()
    expect((await screen.findByLabelText<HTMLTextAreaElement>('Unsent note')).value).toBe('Keep this')
    expect(document.querySelector('[data-slot="refused-note"]')?.textContent).toContain('Migrate the table: The task has a newer result.')
    expect(openId()).toBe('new')
    expect(posts()).toHaveLength(1)
  })

  it.each(['Mark read', 'Archive', 'Retry'])('keeps the text of a refused %s when the user goes on before the page has read the newer result', async (action) => {
    startCockpit(three())
    open(name)
    fireEvent.change(await note(), { target: { value: ' Keep this ' } })
    const answer = hold(/\/bad\//)
    await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
    fireEvent.click(button(action))
    // The reads after the refusal still say the older result, so its form stays.
    await answer(jsonResponse({ code: 'stale_result', error: 'The task has a newer result.' }, 409))
    await screen.findByText(/Migrate the table: The task has a newer result\./)
    expect(document.querySelector('[data-slot="refused-note"]')).toBeNull()
    expect((await note()).value).toBe(' Keep this ')
    press('j')
    expect(openId()).toBe('new')
    expect((await screen.findByLabelText<HTMLTextAreaElement>('Unsent note')).value).toBe(' Keep this ')
    expect(document.querySelector('[data-slot="refused-note-place"]')?.textContent).toMatch(/^acme/i)
    expect(posts()).toHaveLength(1)
    // The text is only in the notice, so Dismiss ends it although no read closed the result.
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(hasUnsentInput()).toBe(false)
    fireEvent.click(row('bad'))
    expect((await note()).value).toBe('')
  })

  it.each([
    ['another row', () => fireEvent.click(row('new')), ['Keep this']],
    ['leaving the page', page => { page.leave(); page.back() }, ['Keep this']],
    ['Next', () => fireEvent.click(button('Next')), []],
  ] satisfies [string, (page: ReturnType<typeof open>) => void, string[]][])('keeps the text of a refused Retry past a gone result unless the user ends it (%s)', async (_way, goOn, kept) => {
    startCockpit(three())
    const page = open(name)
    fireEvent.change(await note(), { target: { value: 'Keep this' } })
    const answer = hold(/\/bad\//)
    await waitFor(() => expect(button('Retry').matches(':disabled')).toBe(false))
    fireEvent.click(button('Retry'))
    patch('bad', undefined, { error: 'Failed again', resultId: 'second' })
    await answer(jsonResponse({ code: 'stale_result', error: 'The task has a newer result.' }, 409))
    await page.refresh()
    const unsent = (place: string) => [...document.querySelectorAll<HTMLTextAreaElement>(`[data-slot="${place}"] [aria-label="Unsent note"]`)].map(({ value }) => value)
    const gone = () => document.querySelectorAll('[data-slot="result-gone"]').length
    const inFrame = () => {
      expect(gone()).toBe(1)
      expect(unsent('result-gone')).toEqual(['Keep this'])
      expect(unsent('refused-note')).toEqual([])
    }
    await waitFor(inFrame)
    // J and K wait until the user has answered the frame.
    press('j')
    press('k')
    inFrame()
    goOn(page)
    await waitFor(() => expect(gone()).toBe(0))
    expect(unsent('refused-note')).toEqual(kept)
    expect(screen.queryAllByDisplayValue('Keep this')).toHaveLength(kept.length)
    expect(hasUnsentInput()).toBe(kept.length > 0)
  })

  it.each(['Mark read', 'Archive', 'Retry'].flatMap(action => [[action, false], [action, true]] as const))(
    'says nothing about an earlier refusal after an accepted %s (the user went on: %s)', async (action, wentOn) => {
      startCockpit(three())
      open(name)
      fireEvent.change(await note(), { target: { value: 'Keep this' } })
      await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
      const refuse = hold(/\/bad\//)
      fireEvent.click(button(action))
      await refuse(jsonResponse({ code: 'stale_result', error: 'The task has a newer result.' }, 409))
      await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
      const accept = hold(/\/bad\//)
      fireEvent.click(button(action))
      if (wentOn) press('j')
      await accept(jsonResponse(cockpit.tasks.find(({ id }) => id === 'bad')))
      await waitFor(() => expect(hasUnsentInput()).toBe(false))
      expect(document.querySelector('[data-slot="refused-note"]')).toBeNull()
      expect(screen.queryByDisplayValue('Keep this')).toBeNull()
    })
})

describe('a list that cannot be read after an accepted action', () => {
  it('is named on the row, which takes no second action', async () => {
    startCockpit(three())
    const { client } = open()
    client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } })
    await note()
    cockpit.readList = () => jsonResponse({ error: 'Down' }, 500)
    fireEvent.click(button('Mark read'))
    await waitFor(() => expect(openId()).toBe('new'))
    const again = await within(row('bad')).findByRole('button', { name: 'Read again' })
    expect(row('bad').tagName).toBe('DIV')
    expect(screen.getByRole('button', { name: 'Mark all read 2' })).toBeTruthy()
    fireEvent.click(row('bad'))
    press('k')
    expect(openId()).toBe('new')
    cockpit.readList = undefined
    fireEvent.click(again)
    await waitFor(() => expect(row('bad')).toBeUndefined())
    expect(posts()).toEqual(['/p/acme/runs/bad/read'])
  })

  it('does not blame the search when the last result was read', async () => {
    startCockpit([failed()])
    const { client } = open()
    client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } })
    await note()
    cockpit.readList = () => jsonResponse({ error: 'Down' }, 500)
    fireEvent.click(button('Mark read'))
    await within(await waitFor(() => row('bad') ?? expect.fail('The row is not closed.'))).findByRole('button', { name: 'Read again' })
    expect(screen.getByText('Not all results could be read yet.')).toBeTruthy()
    expect(screen.queryByText('No unread result matches the search and the filters.')).toBeNull()
  })

  it('is named on the row of another host too', async () => {
    cockpit.host = makeHostRunsIndexState('lab', { label: 'Lab' })
    startCockpit([failed({ id: 'far', hostId: 'lab' }), task('far2', 'Second', 8, { hostId: 'lab' })])
    open('workspace')
    await note()
    let down = true
    api.prepend({ path: /\/hosts\/runs-index\?hostId=lab$/, respond: () => down ? jsonResponse({ error: 'Down' }, 503) : undefined })
    fireEvent.click(button('Mark read'))
    await waitFor(() => expect(openId()).toBe('far2'))
    const again = await within(row('far')).findByRole('button', { name: 'Read again' })
    down = false
    fireEvent.click(again)
    await waitFor(() => expect(row('far')).toBeUndefined())
    expect(posts()).toHaveLength(1)
  })
})
