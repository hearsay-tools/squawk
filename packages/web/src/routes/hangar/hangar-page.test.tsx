// real-clock: fixed timestamps, no assertions about wall-clock age.
import type { HostRunsIndexState } from '@open-mercato/cezar-api-client'
import { RUN_STATUS, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { hasUnsentInput } from '@/lib/version-reload'
import { jsonResponse } from '@/test/fetch-routes'
import { makeHostRunsIndexState } from '@/test/multi-host.testkit'
import {
  api, button, closedRows, cockpit, details, failed, find, focused, frame, hold, note, open, openId, openMenu, patch, places, posts, press, readRow,
  readRows, row, SEEN, setUpHangarPage, startCockpit, step, type Task, task, three,
} from './hangar-page.testkit'

setUpHangarPage()

describe.each(['project', 'workspace'] as const)('the unread results of the %s', (name) => {
  it('opens the first failed result in place and has a row for each other one', async () => {
    startCockpit([...three(), task('seen', 'Seen before', 8, { seenAt: SEEN })])
    open(name)
    await waitFor(() => expect(openId()).toBe('bad'))
    expect(closedRows().map(item => item.dataset.runId)).toEqual(['new', 'old'])
    expect(['bad', 'new', 'old', 'seen'].map(places)).toEqual([1, 1, 1, 1])
    expect(row('seen')).toBeUndefined()
    expect(document.querySelector('[data-slot="result-error"]')?.textContent).toBe('Type check failed\nin two files')
  })

  it('sends no write for a click, J or K, and asks for the detail of the open result once', async () => {
    startCockpit(three())
    open(name)
    await note()
    press('j')
    expect(openId()).toBe('new')
    await waitFor(() => expect(details()).toEqual(['bad', 'new']))
    // A held key moves one result, so the results that it would pass send nothing.
    press('j', { repeat: true })
    press('j', { repeat: true })
    expect(openId()).toBe('new')
    press('k')
    fireEvent.click(row('old'))
    await waitFor(() => expect(openId()).toBe('old'))
    expect(focused()).toBe('hangar-focus')
    await waitFor(() => expect(details()).toEqual(['bad', 'new', 'bad', 'old']))
    expect(posts()).toEqual([])
  })

  it('keeps typed text with its result over a move, the archive and a reopened page', async () => {
    startCockpit(three())
    const page = open(name)
    fireEvent.change(await note(), { target: { value: 'For this one' } })
    press('j')
    const other = await screen.findByLabelText<HTMLTextAreaElement>('Message to continue the task')
    expect(other.value).toBe('')
    expect(button('Send').matches(':disabled')).toBe(true)
    press('k')
    expect((await note()).value).toBe('For this one')
    fireEvent.click(document.querySelector('[data-slot="hangar-view-link"][data-view="archived"]')!)
    await waitFor(() => expect(frame()).toBeNull())
    expect(screen.queryByRole('button', { name: /Mark all read/ })).toBeNull()
    fireEvent.click(document.querySelector('[data-slot="hangar-view-link"][data-view="active"]')!)
    expect((await note()).value).toBe('For this one')
    page.leave()
    expect(hasUnsentInput()).toBe(true)
  })

  it('has the number of the bar in the heading after each action', async () => {
    startCockpit([...three(), failed({ id: 'worse', finishedAt: '2026-12-27T08:00:00.000Z' })])
    open(name)
    const heading = () => screen.getByRole('heading', { level: 1 }).textContent
    await note()
    expect(heading()).toBe('2 failed results to read')
    const act = async (action: string, next: string, title: string) => {
      const control = button(action)
      await waitFor(() => expect(control.matches(':disabled')).toBe(false))
      fireEvent.click(control)
      await waitFor(() => expect(openId()).toBe(next))
      await waitFor(() => expect(heading()).toBe(title))
    }
    await act('Retry', 'worse', '1 failed result to read')
    await act('Mark read', 'new', '2 unread results')
    await act('Archive', 'old', '1 unread result')
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all read 1' }))
    await waitFor(() => expect(heading()).toBe('No unread results'))
  })

  it('gives the focus to the empty column after the last action', async () => {
    startCockpit([failed(), task('seen', 'Seen before', 8, { seenAt: SEEN })])
    open(name)
    await note()
    button('Mark read').focus()
    fireEvent.click(button('Mark read'))
    const region = await screen.findByRole('region', { name: 'No unread results' })
    await waitFor(() => expect(document.activeElement).toBe(region))
    expect(region.textContent).toBe('New results appear here.')
  })

  it('leaves the focus in the search field when an action ends after the user went there', async () => {
    startCockpit(three())
    open(name)
    await note()
    const answer = hold(/bad\/archive$/)
    fireEvent.click(button('Archive'))
    const search = screen.getByRole('textbox', { name: /^Search/ })
    search.focus()
    await answer()
    await waitFor(() => expect(openId()).toBe('new'))
    expect(document.activeElement).toBe(search)
  })

  it('narrows the results with the search, without a notice, a lost note or a moved focus', async () => {
    startCockpit([...three(), task('seen', 'Seen before', 8, { seenAt: SEEN })])
    open(name)
    fireEvent.change(await note(), { target: { value: 'Still here' } })
    const search = screen.getByRole<HTMLInputElement>('textbox', { name: /^Search/ })
    const type = (value: string) => { search.focus(); fireEvent.change(search, { target: { value } }) }
    type('checkout')
    await waitFor(() => expect(openId()).toBe('new'))
    expect(closedRows()).toEqual([])
    expect(screen.queryByText(/no longer unread/)).toBeNull()
    expect(document.activeElement).toBe(search)
    expect(screen.getByRole('button', { name: 'Mark all read 1' })).toBeTruthy()
    type('nothing like this')
    expect(await screen.findByText('No unread result matches the search and the filters.')).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'No unread results' })).toBeNull()
    expect(document.activeElement).toBe(search)
    type('')
    await waitFor(() => expect(openId()).toBe('bad'))
    expect((await note()).value).toBe('Still here')
    expect(document.activeElement).toBe(search)
  })

  it('opens the thread and a new task in the project of the task', async () => {
    startCockpit([failed(), task('seen', 'Seen before', 8, { seenAt: SEEN })])
    open(name)
    await note()
    const href = (label: string) => screen.getByRole('link', { name: label }).getAttribute('href')
    expect(href('Open task')).toBe('/p/acme/tasks/bad')
    expect(screen.queryByRole('link', { name: 'New task' })).toBeNull()
    expect(href(name === 'project' ? 'Start another task' : 'Start a task')).toBe('/p/acme/new')
  })

  it('shows the state of a pull request on the row and in the open frame', async () => {
    startCockpit([failed(), task('new', 'Checkout fix', 11, { pullRequestUrl: 'https://github.com/acme/app/pull/412' })])
    api.prepend({ path: /\/p\/acme\/github\/ref-status/, respond: () => jsonResponse({ available: true, prs: { 412: 'ready' }, issues: {}, conflicts: [], recheckAfterMs: null }) })
    open(name)
    await waitFor(() => expect(row('new').textContent).toContain('PR #412 ready to merge'))
    fireEvent.click(row('new'))
    expect(document.querySelector('[data-slot="result-details"]')?.textContent).toContain('PR #412 ready to merge')
  })

  it('shows a second failure as a new result with an empty note', async () => {
    startCockpit([failed()])
    const page = open(name)
    fireEvent.change(await note(), { target: { value: 'First try' } })
    await waitFor(() => expect(button('Retry').matches(':disabled')).toBe(false))
    fireEvent.click(button('Retry'))
    await screen.findByRole('region', { name: 'No unread results' })
    patch('bad', undefined, { status: RUN_STATUS.failed, finishedAt: '2026-12-27T12:00:00.000Z' })
    await page.refresh()
    await waitFor(() => expect(openId()).toBe('bad'))
    expect((await note()).value).toBe('')
  })

  it.each(['list', 'detail'])('takes no action for a result that finished again, as soon as the %s says so', async (source) => {
    startCockpit(three())
    const page = open(name)
    await note()
    if (source === 'detail') press('j')
    patch('bad', undefined, { error: 'Failed again', finishedAt: '2026-12-27T12:00:00.000Z' })
    if (source === 'detail') press('k')
    else await page.refresh()
    expect(await screen.findByText('This result is no longer unread.')).toBeTruthy()
    for (const action of ['Mark read', 'Archive', 'Retry']) expect(within(frame()!).queryByRole('button', { name: action })).toBeNull()
    press('e')
    expect(posts()).toEqual([])
    await page.refresh()
    await waitFor(() => expect(row('bad')?.textContent).toContain('Failed again'))
    fireEvent.click(button('Next'))
    await waitFor(() => expect(openId()).toBe('new'))
    expect(find('bad')?.seenAt).toBeUndefined()
  })

  it('names a project that could not be read and never says that nothing is unread', async () => {
    startCockpit([task('seen', 'Seen before', 8, { seenAt: SEEN })])
    const page = open(name)
    await screen.findByRole('region', { name: 'No unread results' })
    page.client.setDefaultOptions({ queries: { ...page.client.getDefaultOptions().queries, retry: false } })
    if (name === 'workspace') cockpit.unreadProjects = ['acme']
    else cockpit.readList = () => jsonResponse({ error: 'Down' }, 500)
    await page.refresh()
    expect(await screen.findByText('Could not read 1 project: Acme')).toBeTruthy()
    expect(document.body.textContent).not.toContain('No unread results')
    expect(screen.queryByRole('region', { name: 'No unread results' })).toBeNull()
    expect(screen.getByText('Not all results could be read yet.')).toBeTruthy()
  })
})

describe('the open frame', () => {
  it.each([
    ['its report', { report: { headline: 'Shipped the fix', state: 'All **green**' } }, 'Shipped the fixAll green'],
    ['its closing summary', { doneAccepted: { summary: 'Closed the last gap', at: SEEN } }, 'Closed the last gap'],
    ['no words', {}, 'No summary.'],
  ])('shows a finished task with %s', async (_name, extra, text) => {
    startCockpit([task('new', 'Checkout fix', 11, extra as Partial<Task>)])
    open()
    await screen.findByLabelText('Message to continue the task')
    const shown = () => document.querySelector('[data-slot="result-summary"]') ?? screen.getByText('No summary.')
    // The headline is there first, from the list. The rest comes with the detail.
    await waitFor(() => expect(shown().textContent?.replaceAll('\n', '')).toBe(text))
  })

  it('links only the web addresses of a summary, because the page has no files of the task', async () => {
    startCockpit([task('new', 'Checkout fix', 11, { doneAccepted: { summary: 'See [the pull request](https://github.com/acme/app/pull/7) and [the notes](docs/notes.md).', at: SEEN } } as Partial<Task>)])
    open()
    await waitFor(() => expect(document.querySelector('[data-slot="result-summary"]')?.textContent).toContain('the notes'))
    const links = [...document.querySelectorAll('[data-slot="result-summary"] a')]
    expect(links.map(link => [link.textContent, link.getAttribute('href')])).toEqual([['the pull request', 'https://github.com/acme/app/pull/7']])
  })

  it('names the failed step of a workflow with several steps only', async () => {
    startCockpit([failed({ steps: [step('a', 'Work', STEP_STATUS.done), { ...step('b', 'Verify', STEP_STATUS.failed), sessionId: 'b' }] }), failed({ id: 'one', finishedAt: '2026-12-27T08:00:00.000Z' })])
    open()
    expect(await screen.findByText('Failed in Verify')).toBeTruthy()
    press('j')
    await note()
    expect(within(frame()!).getByText('Failed')).toBeTruthy()
  })

  it('has no field for a task that cannot be continued, says why and keeps the other actions', async () => {
    startCockpit([failed({ steps: [{ ...step('s', 'Work', STEP_STATUS.failed), startedAt: SEEN }] })])
    open()
    expect(await screen.findByText('This task cannot be continued, because it has no saved session.')).toBeTruthy()
    expect(within(frame()!).queryByRole('textbox')).toBeNull()
    expect(within(frame()!).queryByRole('button', { name: 'Retry' })).toBeNull()
    fireEvent.click(button('Mark read'))
    await waitFor(() => expect(posts()).toEqual(['/p/acme/runs/bad/read']))
  })

  it('can still archive when the detail does not load, and loads it on request', async () => {
    startCockpit(three())
    let down = true
    api.prepend({ method: 'GET', path: /\/runs\/bad$/, respond: () => down ? jsonResponse({ error: 'Down' }, 404) : undefined })
    open()
    const reload = await screen.findByRole('button', { name: 'Reload details' }, { timeout: 5000 })
    expect(button('Archive').matches(':disabled')).toBe(false)
    down = false
    fireEvent.click(reload)
    expect(await note()).toBeTruthy()
  })
})

describe('the results of another host', () => {
  const lab = (extra: Partial<HostRunsIndexState> = {}) => makeHostRunsIndexState('lab', { label: 'Lab', ...extra })
  const remote = () => failed({ id: 'far', title: 'Far away', hostId: 'lab' })

  it('puts read results of other hosts last, routes their menus and disables offline rows', async () => {
    cockpit.host = lab()
    startCockpit([task('near', 'Local', 6, { seenAt: SEEN }), ...['first', 'second', 'third', 'last'].map(id =>
      task(id, id, 11, { seenAt: SEEN, hostId: 'lab', pinned: true }))])
    const page = open('workspace')
    await waitFor(() => expect(readRows()).toHaveLength(5))
    expect(readRows()[0]?.dataset.runId).toBe('near')
    expect(screen.getByRole('heading', { name: 'On other hosts' })).toBeTruthy()
    expect(readRow('first').textContent).toContain('Lab')
    expect(within(readRow('first')).getByRole('link').getAttribute('href')).toBe('/h/lab/p/acme/tasks/first')
    for (const [id, label, action] of [['first', 'Unpin', 'pin'], ['second', 'Mark unread', 'unread'], ['third', 'Archive', 'archive']] as const) {
      const menu = await openMenu(id)
      fireEvent.click(menu.getByRole('menuitem', { name: label }))
      await waitFor(() => expect(api.requests.some(r => r.url === `/api/v1/hosts/lab/api/v1/p/acme/runs/${id}/${action}`)).toBe(true))
      await waitFor(() => expect(within(readRow('last')).getByRole('button').matches(':disabled')).toBe(false))
    }
    cockpit.host = lab({ state: 'unreachable', stale: true })
    await page.refresh()
    await waitFor(() => expect(readRow('last').textContent).toContain('host is offline'))
    expect(within(readRow('last')).getByRole('button').matches(':disabled')).toBe(true)
    expect(within(readRow('last')).queryByRole('link')).toBeNull()
    expect(posts()).toHaveLength(3)
  })

  it('stand under their own heading and take every action on that host', async () => {
    cockpit.host = lab()
    startCockpit([task('new', 'Checkout fix', 11), remote(), { ...remote(), id: 'far2', title: 'Second far one' }, { ...remote(), id: 'far3', title: 'Third far one' }])
    open('workspace')
    await waitFor(() => expect(closedRows()).toHaveLength(3))
    expect(openId()).toBe('new')
    const heading = screen.getByRole('heading', { name: 'On other hosts' })
    expect(heading.compareDocumentPosition(frame()!) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
    expect(heading.compareDocumentPosition(row('far')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(row('far'))
    expect(within(frame()!).getByRole('link', { name: 'Open task' }).getAttribute('href')).toBe('/h/lab/p/acme/tasks/far')
    for (const [id, action, path] of [['far', 'Mark read', 'read'], ['far2', 'Archive', 'archive'], ['far3', 'Retry', 'continue']] as const) {
      await waitFor(() => expect(openId()).toBe(id))
      await note()
      fireEvent.click(button(action))
      await waitFor(() => expect(api.requests.filter(({ method }) => method === 'POST').at(-1)?.url).toContain(`/hosts/lab/api/v1/p/acme/runs/${id}/${path}`))
      await waitFor(() => expect(row(id)).toBeUndefined())
    }
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(find('far2', 'lab')?.archived).toBe(false))
    expect(api.requests.filter(({ method }) => method === 'POST').every(({ url }) => url.includes('/hosts/lab/'))).toBe(true)
  })

  it('show the state of a pull request that their host knows', async () => {
    cockpit.host = lab()
    startCockpit([task('far', 'Far away', 11, { hostId: 'lab', pullRequestUrl: 'https://github.com/acme/app/pull/7' }), failed({ hostId: 'lab' })])
    api.prepend({ path: /\/hosts\/lab\/api\/v1\/p\/acme\/github\/ref-status/, respond: () => jsonResponse({ available: true, prs: { 7: 'merged' }, issues: {}, conflicts: [], recheckAfterMs: null }) })
    open('workspace')
    await waitFor(() => expect(row('far').textContent).toContain('PR #7 merged'))
  })

  it('has its actions off and says so while that host is offline, and sends it no request', async () => {
    cockpit.host = lab({ state: 'unreachable', stale: true })
    startCockpit([remote(), task('far2', 'Second task', 8, { hostId: 'lab' })])
    open('workspace')
    await waitFor(() => expect(openId()).toBe('far'))
    expect(row('far2').textContent).toContain('host is offline')
    expect(within(frame()!).getByText('Lab is offline. You can act on this result when it is connected.')).toBeTruthy()
    for (const action of ['Open task', 'Mark read', 'Archive']) expect(button(action).matches(':disabled')).toBe(true)
    press('e')
    expect(posts()).toEqual([])
    expect(details()).toEqual([])
    expect(screen.queryByRole('button', { name: /Mark all read/ })).toBeNull()
  })

  it('names the host that refuses Mark all read and keeps its results', async () => {
    cockpit.host = lab()
    startCockpit([task('new', 'Checkout fix', 11), { ...task('far', 'Far away', 9), hostId: 'lab' }])
    open('workspace')
    await waitFor(() => expect(closedRows()).toHaveLength(1))
    cockpit.gate = url => url.includes('/hosts/lab/') ? jsonResponse({ error: 'Tunnel dropped' }, 503) : undefined
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 2' }))
    await waitFor(() => expect(screen.getAllByRole('alert').map(item => item.textContent).join()).toMatch(/failed on Lab \(.*Tunnel dropped.*\)\. The other results are read\./))
    await waitFor(() => expect(places('far')).toBe(1))
    expect(find('new')?.seenAt).toBe(SEEN)
  })

  it('does not say that nothing is unread before every host has answered', async () => {
    cockpit.host = lab({ loaded: false })
    startCockpit([task('seen', 'Seen before', 8, { seenAt: SEEN })])
    open('workspace')
    expect(await screen.findByText('Not all results could be read yet.')).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'No unread results' })).toBeNull()
  })
})

it('keeps the resource columns choice over a visit to results', async () => {
  startCockpit([task('old', 'Checkout', 8, { archived: true })])
  open()
  const archive = () => fireEvent.click(document.querySelector('[data-slot="hangar-view-link"][data-view="archived"]')!)
  await screen.findByRole('link', { name: /^Archive/ })
  archive()
  fireEvent.click(await screen.findByRole('button', { name: 'Columns' }))
  fireEvent.click(screen.getByRole('button', { name: 'Resource columns' }))
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  const presentation = () => document.querySelector('[data-route="finished"]')?.getAttribute('data-presentation')
  await waitFor(() => expect(presentation()).toBe('resources'))
  fireEvent.click(document.querySelector('[data-slot="hangar-view-link"][data-view="active"]')!)
  await waitFor(() => expect(presentation()).toBe('results'))
  archive()
  await waitFor(() => expect(presentation()).toBe('resources'))
})
