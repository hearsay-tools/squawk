// real-clock: fixed timestamps, no assertions about wall-clock age.
import type { ProjectsResponse } from '@open-mercato/cezar-api-client'
import type { QueryClient } from '@tanstack/react-query'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { queryKeys, workspaceQueryKeys } from '@/api/query-keys'
import { runsIndexSync } from '@/api/runs-index-sync'
import { hasUnsentInput } from '@/lib/version-reload'
import { jsonResponse } from '@/test/fetch-routes'
import { makeHostRunsIndexState, makeHostsRunsIndexResponse } from '@/test/multi-host.testkit'
import {
  api, button, cockpit, failed, find, hold, note, open, openId, patch, posts, press, retried, row, SEEN, setUpHangarPage, startCockpit, summary,
  task, three,
} from './hangar-page.testkit'

setUpHangarPage()

describe.each(['project', 'workspace'] as const)('the unread results of the %s', (name) => {
  it('keeps a note of a result that was read elsewhere until the user goes on', async () => {
    startCockpit(three())
    const page = open(name)
    fireEvent.change(await note(), { target: { value: 'Not sent yet' } })
    patch('bad', undefined, { seenAt: SEEN })
    await page.refresh()
    expect(await screen.findByText('This result is no longer unread.')).toBeTruthy()
    expect(screen.getByLabelText('Unsent note')).toHaveProperty('value', 'Not sent yet')
    expect(screen.getByText(/does not reload this page for an update before that/)).toBeTruthy()
    expect(hasUnsentInput()).toBe(true)
    press('e')
    expect(posts()).toEqual([])
    fireEvent.click(button('Next'))
    await waitFor(() => expect(openId()).toBe('new'))
    expect(hasUnsentInput()).toBe(false)
  })

  it.each(['read', 'archived'])('gives the note back to the field when a result %s elsewhere is unread again', async (change) => {
    startCockpit(three())
    const page = open(name)
    fireEvent.change(await note(), { target: { value: 'Use the other table' } })
    patch('bad', undefined, change === 'read' ? { seenAt: SEEN } : { archived: true })
    await page.refresh()
    expect(await screen.findByLabelText('Unsent note')).toHaveProperty('value', 'Use the other table')
    patch('bad', undefined, { seenAt: undefined, archived: false })
    await page.refresh()
    expect((await note()).value).toBe('Use the other table')
    expect(hasUnsentInput()).toBe(true)
    await waitFor(() => expect(button('Retry').matches(':disabled')).toBe(false))
    fireEvent.click(button('Retry'))
    await waitFor(() => expect(openId()).toBe('new'))
    expect(retried('bad')).toEqual(['Use the other table'])
    expect(hasUnsentInput()).toBe(false)
  })
})

describe.each(['index', 'registry'])('All projects after a failed new read of the %s', (source) => {
  const down = () => jsonResponse({ error: 'Down' }, 500)
  const fail = () => { if (source === 'index') cockpit.readList = down; else cockpit.readProjects = down }
  const recover = () => { cockpit.readList = undefined; cockpit.readProjects = undefined }
  const notice = () => screen.findByText('The task list could not be read again, so it can be old: Down')
  function openWorkspace() {
    const page = open('workspace')
    page.client.setDefaultOptions({ queries: { ...page.client.getDefaultOptions().queries, retry: false } })
    return page
  }

  it.each(['unread', 'read elsewhere'])('keeps the typed note of a result that is %s, through a second failure and Retry', async (state) => {
    startCockpit([...three(), task('seen', 'Seen before', 8, { seenAt: SEEN })])
    const page = openWorkspace()
    fireEvent.change(await note(), { target: { value: 'Not sent yet' } })
    const label = state === 'unread' ? 'Retry instruction (optional)' : 'Unsent note'
    if (state !== 'unread') {
      patch('bad', undefined, { seenAt: SEEN })
      await page.refresh()
    }
    const field = await screen.findByLabelText(label)
    expect(document.querySelector('[data-slot="mark-all-read"]')).not.toBeNull()
    runsIndexSync(page.client).ready('g1', 1)
    fail()
    for (let read = 0; read < 2; read += 1) {
      await page.refresh()
      expect(await notice()).toBeTruthy()
      expect(screen.getByLabelText(label)).toBe(field)
      expect(field).toHaveProperty('value', 'Not sent yet')
      expect(document.querySelector('[data-slot="mark-all-read"]')).toBeNull()
      expect(document.querySelector('[data-slot="archive-read-results"]')).toBeNull()
      // A usage tick, a task frame and an edit of a project write the cache. None is a read of the list.
      const title = `Renamed ${read}`
      act(() => {
        const sync = runsIndexSync(page.client)
        sync.usage('acme', { seen: { cpuPct: read + 1, rssBytes: 1, procCount: 1 } })
        sync.flush()
        sync.run('acme', { type: 'run-summary', seq: read + 2, relationships: '', summary: { ...summary(find('seen')!), title } })
        sync.flush()
        page.client.setQueryData<ProjectsResponse>(workspaceQueryKeys.projects, list => list && { ...list, projects: [...list.projects] })
      })
      expect(page.client.getQueryState(source === 'index' ? workspaceQueryKeys.runsIndex : workspaceQueryKeys.projects)?.error).toBeNull()
      expect(await screen.findByText(title)).toBeTruthy()
      expect(await notice()).toBeTruthy()
      expect(screen.getByLabelText(label)).toBe(field)
      expect(field).toHaveProperty('value', 'Not sent yet')
      expect(document.querySelector('[data-slot="mark-all-read"], [data-slot="archive-read-results"]')).toBeNull()
    }
    recover()
    fireEvent.click(within(document.querySelector<HTMLElement>('[data-slot="workspace-unread-notice"]')!).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(document.querySelector('[data-slot="workspace-unread-notice"]')).toBeNull())
    expect(screen.getByLabelText(label)).toBe(field)
    expect(field).toHaveProperty('value', 'Not sent yet')
    expect(document.querySelector('[data-slot="mark-all-read"]')).not.toBeNull()
  })

  it('stays old when only the other list can be read again', async () => {
    startCockpit(three())
    const page = openWorkspace()
    await note()
    const retry = () => fireEvent.click(within(document.querySelector<HTMLElement>('[data-slot="workspace-unread-notice"]')!).getByRole('button', { name: 'Retry' }))
    const other = source === 'index' ? workspaceQueryKeys.projects : workspaceQueryKeys.runsIndex
    cockpit.readList = cockpit.readProjects = down
    await page.refresh()
    await waitFor(() => expect(page.client.getQueryState(other)?.status).toBe('error'))
    expect(await notice()).toBeTruthy()
    recover()
    fail()
    retry()
    await waitFor(() => expect(page.client.getQueryState(other)).toMatchObject({ status: 'success', fetchStatus: 'idle' }))
    await waitFor(() => expect(page.client.isFetching()).toBe(0))
    expect(await notice()).toBeTruthy()
    expect(document.querySelector('[data-slot="mark-all-read"]')).toBeNull()
    recover()
    retry()
    await waitFor(() => expect(document.querySelector('[data-slot="workspace-unread-notice"]')).toBeNull())
    expect(document.querySelector('[data-slot="mark-all-read"]')).not.toBeNull()
  })

  it('does not say that nothing is unread or read while the list is old', async () => {
    startCockpit([])
    const page = openWorkspace()
    await screen.findByRole('region', { name: 'No unread results' })
    expect(screen.getByText('No read results.')).toBeTruthy()
    fail()
    await page.refresh()
    expect(await notice()).toBeTruthy()
    expect(document.body.textContent).not.toContain('No unread results')
    expect(screen.queryByRole('region', { name: 'No unread results' })).toBeNull()
    expect(screen.queryByText('No read results.')).toBeNull()
    expect(screen.getByText('Not all results could be read yet.')).toBeTruthy()
  })

  it('does not say that nothing matches a search of an old list', async () => {
    startCockpit([...three(), task('seen', 'Seen before', 8, { seenAt: SEEN })])
    const page = openWorkspace()
    await note()
    fireEvent.change(screen.getByLabelText('Search tasks across projects'), { target: { value: 'nowhere' } })
    expect(await screen.findByText('No unread result matches the search and the filters.')).toBeTruthy()
    expect(screen.getByText('No matching tasks')).toBeTruthy()
    fail()
    await page.refresh()
    expect(await notice()).toBeTruthy()
    expect(screen.getByText('Not all results could be read yet.')).toBeTruthy()
    expect(screen.queryByText('No unread result matches the search and the filters.')).toBeNull()
    expect(screen.queryByText('No matching tasks')).toBeNull()
  })

  it('does not say that nothing is read beside an unread result of an old list', async () => {
    startCockpit(three())
    const page = openWorkspace()
    expect(await screen.findByText('No read results.')).toBeTruthy()
    fail()
    await page.refresh()
    expect(await notice()).toBeTruthy()
    expect(screen.queryByText('No read results.')).toBeNull()
  })
})

describe('a typed note', () => {
  const type = async (value: string) => fireEvent.change(await note(), { target: { value } })
  const readElsewhere = () => patch('bad', undefined, { seenAt: SEEN })
  const unreadElsewhere = () => patch('bad', undefined, { seenAt: undefined })
  /** A read of the list that another page of the cockpit asks for. */
  const reread = ({ client }: { client: QueryClient }) => act(async () => {
    await client.fetchQuery({ queryKey: queryKeys.runs.list('acme'), queryFn: () => cockpit.tasks.map(summary), staleTime: 0 })
  })

  it('is still in the field when only the detail knew that the result was read elsewhere', async () => {
    startCockpit(three())
    const page = open()
    await type('Use the other table')
    const reread = () => act(async () => { await page.client.invalidateQueries({ queryKey: queryKeys.runs.detail('bad', 'acme') }) })
    readElsewhere()
    await reread()
    expect(await screen.findByLabelText('Unsent note')).toHaveProperty('value', 'Use the other table')
    unreadElsewhere()
    await reread()
    expect((await note()).value).toBe('Use the other table')
  })

  it.each(['Mark read', 'Archive', 'Retry'])('is still in the field after a refused %s that crossed a read elsewhere', async (action) => {
    startCockpit(three())
    const page = open()
    await type('Use the other table')
    await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
    const answer = hold(/\/bad\//)
    fireEvent.click(button(action))
    readElsewhere()
    await page.refresh()
    await answer(jsonResponse({ error: 'Not now' }, 409))
    expect(await screen.findByLabelText('Unsent note')).toHaveProperty('value', 'Use the other table')
    unreadElsewhere()
    await page.refresh()
    expect((await note()).value).toBe('Use the other table')
  })

  it('is still in the field when Mark all read took its result and it is unread again', async () => {
    startCockpit(three())
    const page = open()
    await type('Use the other table')
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 3' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all read' }))
    expect(await screen.findByLabelText('Unsent note')).toHaveProperty('value', 'Use the other table')
    unreadElsewhere()
    await page.refresh()
    expect((await note()).value).toBe('Use the other table')
  })

  it('goes with the user from a result that is gone, also when the page is left', async () => {
    startCockpit(three())
    const page = open()
    await type('Use the other table')
    readElsewhere()
    await page.refresh()
    await screen.findByLabelText('Unsent note')
    page.leave()
    expect(hasUnsentInput()).toBe(false)
  })

  it('stays while its project cannot be read, also when the user goes on', async () => {
    startCockpit(three())
    const page = open('workspace')
    await type('Use the other table')
    cockpit.unreadProjects = ['acme']
    const all = cockpit.tasks
    cockpit.tasks = []
    await page.refresh()
    expect(await screen.findByLabelText('Unsent note')).toHaveProperty('value', 'Use the other table')
    fireEvent.click(button('Close'))
    cockpit.unreadProjects = []
    cockpit.tasks = all
    await page.refresh()
    await waitFor(() => expect(openId()).toBe('bad'))
    expect((await note()).value).toBe('Use the other table')
  })

  it('stays while its host is offline', async () => {
    cockpit.host = makeHostRunsIndexState('lab', { label: 'Lab' })
    startCockpit([failed({ hostId: 'lab' })])
    const page = open('workspace')
    await type('Use the other table')
    cockpit.host = makeHostRunsIndexState('lab', { label: 'Lab', state: 'unreachable', stale: true })
    await page.refresh()
    expect(await screen.findByText(/Lab is offline/)).toBeTruthy()
    cockpit.host = makeHostRunsIndexState('lab', { label: 'Lab' })
    await page.refresh()
    await waitFor(() => expect(screen.queryByText(/Lab is offline/)).toBeNull())
    expect((await note()).value).toBe('Use the other table')
  })

  it('comes back with Undo while an older read of the list still says that the task is archived', async () => {
    cockpit.host = makeHostRunsIndexState('lab', { label: 'Lab' })
    startCockpit([failed({ hostId: 'lab' }), task('far2', 'Second', 8, { hostId: 'lab' })])
    open('workspace')
    await type('Use the other table')
    const reads: (() => void)[] = []
    api.prepend({ path: /\/hosts\/runs-index\?hostId=lab$/, respond: () => {
      const answer = jsonResponse(makeHostsRunsIndexResponse({
        hosts: [cockpit.host!], runs: cockpit.tasks.map(item => ({ ...summary(item), projectId: 'acme', hostId: 'lab' })), eventSeq: ++cockpit.eventSeq,
      }))
      return new Promise<Response>(resolve => { reads.push(() => resolve(answer)) })
    } })
    press('e')
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(find('bad', 'lab')?.archived).toBe(false))
    await act(async () => reads[0]!())
    await waitFor(() => expect(row('bad')).toBeUndefined())
    await waitFor(() => expect(reads).toHaveLength(2))
    await act(async () => reads[1]!())
    fireEvent.click(await waitFor(() => row('bad') ?? expect.fail('The result is not back.')))
    await waitFor(async () => expect((await note()).value).toBe('Use the other table'))
  })

  it.each(['the next result', 'another page'])('comes back with Undo after a slow Archive that a read overtook while the user went to %s', async (place) => {
    startCockpit(three())
    const page = open()
    await type('Use the other table')
    const answer = hold(/bad\/archive$/)
    press('e')
    if (place === 'another page') page.leave()
    else press('j')
    patch('bad', undefined, { archived: true })
    await page.refresh()
    await reread(page)
    await answer()
    cockpit.gate = undefined
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(find('bad')?.archived).toBe(false))
    page.back()
    fireEvent.click(await waitFor(() => row('bad') ?? expect.fail('The result is not back.')))
    await waitFor(async () => expect((await note()).value).toBe('Use the other table'))
  })

  it.each(['Mark read', 'Archive', 'Retry'])('is still there after a slow %s that the server refuses, when a read closed the result meanwhile', async (action) => {
    startCockpit(three())
    const page = open()
    await type('Use the other table')
    await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
    const answer = hold(/\/bad\//)
    fireEvent.click(button(action))
    press('j')
    readElsewhere()
    await page.refresh()
    unreadElsewhere()
    await page.refresh()
    await answer(jsonResponse({ error: 'Not now' }, 409))
    fireEvent.click(await waitFor(() => row('bad') ?? expect.fail('The result is not back.')))
    expect((await note()).value).toBe('Use the other table')
  })

  it('comes back when the user presses Undo again after a refused Undo', async () => {
    startCockpit(three())
    open()
    await type('Use the other table')
    press('e')
    const undo = await screen.findByRole('button', { name: 'Undo' })
    await waitFor(() => expect(row('bad')).toBeUndefined())
    cockpit.gate = () => jsonResponse({ error: 'Not now' }, 409)
    fireEvent.click(undo)
    const refused = await screen.findByText(/Migrate the table: .*Not now/)
    cockpit.gate = undefined
    fireEvent.click(within(refused.closest('[data-slot="toast"]')!).getByRole('button', { name: 'Undo' }))
    fireEvent.click(await waitFor(() => row('bad') ?? expect.fail('The result is not back.')))
    await waitFor(async () => expect((await note()).value).toBe('Use the other table'))
  })

  it('does not come back over a newer text when Undo is late', async () => {
    startCockpit(three())
    const page = open()
    await type('First words')
    press('e')
    const undo = await screen.findByRole('button', { name: 'Undo' })
    await waitFor(() => expect(row('bad')).toBeUndefined())
    patch('bad', undefined, { archived: false })
    await page.refresh()
    fireEvent.click(await waitFor(() => row('bad') ?? expect.fail('The result is not back.')))
    await type('Newer words')
    fireEvent.click(undo)
    await waitFor(() => expect(posts()).toHaveLength(2))
    await page.refresh()
    expect((await note()).value).toBe('Newer words')
  })

  it('does not stay with a closed result that was read elsewhere', async () => {
    startCockpit(three())
    const page = open()
    await type('Use the other table')
    press('j')
    readElsewhere()
    await page.refresh()
    expect(hasUnsentInput()).toBe(false)
  })
})
