// @vitest-environment jsdom -- a page's query client outlives each of its card stacks
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiRun, SupervisorCard } from '@open-mercato/cezar-api-client'
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { cardPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { createQueryClient } from '@/api/query-client'
import { HOSTS_RUNS_INDEX_QUERY_KEY } from '@/api/runs-index-sync'
import { hostRunDetailKey, queryKeys, workspaceQueryKeys } from '@/api/query-keys'
import { resetCardDockMemoryForTests } from '@/lib/card-dock-state'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { hasUnsentInput } from '@/lib/version-reload'
import { installApiRoutes, jsonResponse } from '@/test/fetch-routes'
import { SupervisorCardStack } from './supervisor-card-stack'
import type { EnginePick } from './engine-pills'

vi.mock('./engine-pills', async importOriginal => ({
  ...await importOriginal<typeof import('./engine-pills')>(),
  useResolvedEngine: (pick: EnginePick) => ({ runner: pick.runner ?? 'claude', canRun: true }),
  engineRunBody: () => ({}),
  EnginePills: ({ pick, onChange }: { pick: EnginePick; onChange: (value: EnginePick) => void }) =>
    <button onClick={() => onChange({ ...pick, runner: 'codex' })}>Pick {pick.runner ?? 'default'}</button>,
}))

const record = makeRunRecord({ id: 'release', status: RUN_STATUS.done })
const card: SupervisorCard = {
  id: '00000000-0000-4000-8000-000000000033', title: 'Release notes', kind: 'release-notes', payload: {},
  createdAt: record.createdAt, updatedAt: record.createdAt, createdByRunId: record.id,
  authority: 'operator', blocking: false, phase: cardPhaseSchema.enum.open, notify: 'while-open',
}
const run: ApiRun = { ...record, cards: [card], cardUis: { [card.id]: { fields: [
  { id: 'text', label: 'Note', type: 'text' }, { id: 'agent', label: 'Agent', type: 'engine' },
  { id: 'labels', label: 'Labels', type: 'multi_select', options: [{ value: 'ready', label: 'Ready' }], allowFreeText: true },
] } } }
const note = () => screen.getByLabelText('Note')
const edit = (value: string) => fireEvent.change(note(), { target: { value } })

function page() {
  const client = createQueryClient()
  const stack = (task = run, whole = false, hostId?: string) => (
    <MemoryRouter><QueryClientProvider client={client}>
      <SupervisorCardStack run={task} projectId="project" hostId={hostId}
        host={whole ? { needsYou: { key: 'page', cardId: null, clear: vi.fn() } } : undefined} />
    </QueryClientProvider></MemoryRouter>
  )
  return { client, stack, open: (...args: Parameters<typeof stack>) => render(stack(...args)) }
}

let routes: ReturnType<typeof installApiRoutes> | undefined
afterEach(() => {
  cleanup()
  resetCardDockMemoryForTests()
  routes?.restore()
})

it('keeps fields, a custom value and the engine pick through the whole Needs you page and back', async () => {
  serveDetails(() => jsonResponse(record))
  const { open, client } = page()
  const dock = open()
  expect(hasUnsentInput()).toBe(false)
  fireEvent.click(screen.getByText('Pick default'))
  expect(hasUnsentInput()).toBe(true)
  edit('typed')
  fireEvent.change(screen.getByLabelText('Custom value for Labels'), { target: { value: 'qa' } })
  dock.unmount()
  const whole = open(run, true)
  expect(note()).toHaveProperty('value', 'typed')
  expect(screen.getByText('Pick codex')).toBeTruthy()
  expect(screen.getByLabelText('Custom value for Labels')).toHaveProperty('value', 'qa')
  edit('revised')
  whole.unmount()
  const again = open()
  expect(note()).toHaveProperty('value', 'revised')
  again.unmount()
  client.setQueryData(queryKeys.runs.list('project'), [toRunSummary(record)])
  await waitFor(() => expect(hasUnsentInput()).toBe(false))
})

it('prunes only confirmed closures even with no view, never mixing hosts or tasks', async () => {
  const read = serveDetails(() => jsonResponse(record))
  const { open, client } = page()
  const first = open()
  edit('local')
  first.unmount()
  const remote = open(run, false, 'remote')
  expect(note()).toHaveProperty('value', '')
  edit('remote')
  remote.unmount()
  const other = open({ ...run, id: 'other' })
  expect(note()).toHaveProperty('value', '')
  other.unmount()
  client.setQueryData(workspaceQueryKeys.runsIndex, { runs: [], truncated: ['project'] })
  expect(read).not.toHaveBeenCalled()
  await act(async () => { client.setQueryData(hostRunDetailKey('remote', 'project', record.id), record) })
  expect(routes?.requests.at(-1)?.url).toContain('/hosts/remote/')
  const reopened = open()
  expect(note()).toHaveProperty('value', 'local')
  reopened.unmount()
  const cleared = open(run, false, 'remote')
  expect(note()).toHaveProperty('value', '')
  cleared.unmount()
  client.setQueryData(workspaceQueryKeys.runsIndex, { runs: [], truncated: [] })
  await waitFor(() => expect(hasUnsentInput()).toBe(false))
})

it.each(['submit', 'dismiss', 'failure'])('settles only the original draft after a late %s', async action => {
  const { open, client, stack } = page()
  let finish!: (response: Response) => void
  const send = vi.fn(() => new Promise<Response>(resolve => { finish = resolve }))
  routes = installApiRoutes([
    { method: 'POST', path: /\/cards\//, respond: send },
    { method: 'GET', path: /\/runs\/(release|other)$/, respond: () => jsonResponse({ error: 'not found' }, 404) },
  ])
  const first = open()
  edit('origin')
  fireEvent.click(first.container.querySelector(`[data-action="card-${action === 'dismiss' ? 'dismiss' : 'submit'}"]`)!)
  await waitFor(() => expect(send).toHaveBeenCalledOnce())
  first.rerender(stack({ ...run, id: 'other' }))
  edit('next')
  await act(async () => {
    const dismissed = action === 'dismiss'
    finish(action === 'failure' ? jsonResponse({ error: 'refused' }, 409) : jsonResponse({
      submitted: !dismissed, dismissed, resumed: false, card: { ...card, phase: dismissed ? cardPhaseSchema.enum.dismissed : cardPhaseSchema.enum.submitted },
    }))
  })
  await waitFor(() => expect(client.isMutating()).toBe(0))
  expect(note()).toHaveProperty('value', 'next')
  first.unmount()
  const back = open()
  expect(note()).toHaveProperty('value', action === 'failure' ? 'origin' : '')
  back.unmount()
  client.setQueryData(queryKeys.runs.list('project'), [])
  await waitFor(() => expect(hasUnsentInput()).toBe(false))
})

it('keeps an unapplied custom value without turning the existing choice into custom text', async () => {
  serveDetails(() => jsonResponse(record))
  const { open, client } = page()
  const dock = open()
  fireEvent.click(screen.getByText('Ready'))
  const custom = () => screen.getByLabelText('Custom value for Labels')
  fireEvent.change(custom(), { target: { value: 'ready' } })
  dock.unmount()
  const whole = open(run, true)
  expect(custom()).toHaveProperty('value', 'ready')
  fireEvent.change(custom(), { target: { value: 'read' } })
  expect(screen.getByRole('button', { name: 'Ready' }).getAttribute('aria-pressed')).toBe('true')
  whole.unmount()
  client.setQueryData(queryKeys.runs.list('project'), [])
  await waitFor(() => expect(hasUnsentInput()).toBe(false))
})

it('drops one closed card and retains the other when the project list refreshes', async () => {
  const read = serveDetails(() => jsonResponse(record))
  read.mockReturnValueOnce(jsonResponse(run))
  const { open, client } = page()
  const other = { ...card, id: '00000000-0000-4000-8000-000000000034' }
  const both = { ...run, cards: [card, other], cardUis: { ...run.cardUis, [other.id]: run.cardUis![card.id]! } }
  const select = (id: string) => {
    const tab = document.querySelector(`[role="tab"][data-tab-id="${id}"]`)!
    if (tab.getAttribute('aria-selected') !== 'true') fireEvent.click(tab)
  }
  const first = open(both)
  select(card.id)
  edit('first')
  select(other.id)
  edit('second')
  first.unmount()
  await act(async () => { client.setQueryData(queryKeys.runs.list('project'), [toRunSummary(run)]) })
  const reopened = open(both)
  select(other.id)
  expect(note()).toHaveProperty('value', '')
  select(card.id)
  expect(note()).toHaveProperty('value', 'first')
  reopened.unmount()
  client.setQueryData(queryKeys.runs.list('project'), [])
  await waitFor(() => expect(hasUnsentInput()).toBe(false))
})

it.each(['workspace', 'hosts', 'project'])('keeps workers missing from the %s list until a detail read confirms closure', async source => {
  const read = serveDetails(() => jsonResponse(record))
  const { open, client } = page()
  const hostId = source === 'hosts' ? 'remote' : undefined
  const worker: ApiRun = { ...run, delegation: {
    role: 'worker', permissions: [], parentRunId: 'parent',
    workspace: { kind: 'shared', hostRunId: 'parent', ownerRunId: 'parent', resourceId: 'parent', path: '/work', baselineSha: 'a'.repeat(40) },
  } }
  const view = open(worker, false, hostId)
  edit('child')
  view.unmount()
  if (source === 'workspace') client.setQueryData(workspaceQueryKeys.runsIndex, { runs: [], truncated: [] })
  if (source === 'project') client.setQueryData(queryKeys.runs.list('project'), [])
  if (hostId) client.setQueryData(HOSTS_RUNS_INDEX_QUERY_KEY, {
    runs: [{ ...toRunSummary(makeRunRecord({ id: 'parent' })), projectId: 'project', hostId }],
    hosts: [{ id: hostId, loaded: true, state: 'connected', truncated: [] }],
  })
  expect(read).not.toHaveBeenCalled()
  const back = open(worker, false, hostId)
  expect(note()).toHaveProperty('value', 'child')
  back.unmount()
  const key = hostId ? hostRunDetailKey(hostId, 'project', run.id) : queryKeys.runs.detail(run.id, 'project')
  client.setQueryData(key, { ...worker, cards: [] })
  await waitFor(() => expect(hasUnsentInput()).toBe(false))
})

it('releases the reload hold after a choice returns to the custom default', () => {
  const { open } = page()
  open({ ...run, cardUis: { [card.id]: { fields: [
    { id: 'labels', label: 'Labels', type: 'multi_select', options: [{ value: 'ready', label: 'Ready' }], allowFreeText: true, defaultValues: ['qa'] },
  ] } } })
  fireEvent.click(screen.getByText('Ready'))
  expect(hasUnsentInput()).toBe(true)
  fireEvent.click(screen.getByText('Ready'))
  expect(hasUnsentInput()).toBe(false)
})

const detail = queryKeys.runs.detail(run.id, 'project')
const list = queryKeys.runs.list('project')
function serveDetails(respond: () => Response | Promise<Response>) {
  const read = vi.fn(respond)
  routes = installApiRoutes([{ method: 'GET', path: /\/runs\/release$/, respond: read }])
  return read
}

it.each(['list', 'detail', 'index'])('does not retire an edit on a late %s that predates the card', async source => {
  const { open, client } = page()
  const read = serveDetails(() => jsonResponse(run))
  const view = open()
  edit('keep')
  if (source !== 'list') view.unmount()
  await act(async () => {
    if (source === 'list') client.setQueryData(list, [toRunSummary(record)])
    if (source === 'detail') client.setQueryData(detail, record)
    if (source === 'index') client.setQueryData(workspaceQueryKeys.runsIndex, { runs: [], truncated: [] })
  })
  if (source === 'detail') open(record).unmount() // the stale result can also be the initial prop
  if (source !== 'list') open()
  expect(note()).toHaveProperty('value', 'keep')
  expect(hasUnsentInput()).toBe(true)
  expect(read).toHaveBeenCalledOnce()
  edit('')
})

it('does not join an in-flight detail request that started before the edit', async () => {
  const { open, client } = page()
  let finish!: (value: ApiRun) => void
  const pending = client.fetchQuery({ queryKey: detail, queryFn: () => new Promise<ApiRun>(resolve => { finish = resolve }) })
  const read = serveDetails(() => jsonResponse(run))
  open()
  edit('newer')
  await act(async () => { client.setQueryData(list, []) })
  expect(note()).toHaveProperty('value', 'newer')
  expect(read).toHaveBeenCalledOnce()
  await act(async () => { finish(record); await pending })
  expect(note()).toHaveProperty('value', 'newer')
  edit('')
})

it.each([jsonResponse({}, 503), jsonResponse({ error: 'unreadable' }, 404), jsonResponse({ id: run.id })])(
  'keeps the edit and reload hold after an unusable confirmation until a later signal %#', async response => {
    const { open, client } = page()
    const read = serveDetails(() => jsonResponse(record))
    read.mockReturnValueOnce(response)
    const view = open()
    edit('later')
    view.unmount()
    await act(async () => { client.setQueryData(list, []) })
    expect(read).toHaveBeenCalledOnce()
    expect(hasUnsentInput()).toBe(true)
    const back = open()
    expect(note()).toHaveProperty('value', 'later')
    back.unmount()
    client.setQueryData(detail, record)
    await waitFor(() => expect(hasUnsentInput()).toBe(false))
  },
)

it('retires only unchanged forms when another edit arrives during confirmation', async () => {
  const { open, client } = page()
  let finish!: (value: Response) => void
  const read = serveDetails(() => new Promise(resolve => { finish = resolve }))
  const other = { ...card, id: '00000000-0000-4000-8000-000000000034' }
  const both = { ...run, cards: [card, other], cardUis: { ...run.cardUis, [other.id]: run.cardUis![card.id]! } }
  const view = open(both)
  edit('first')
  fireEvent.click(document.querySelector(`[role="tab"][data-tab-id="${other.id}"]`)!)
  edit('second')
  client.setQueryData(list, [])
  expect(read).toHaveBeenCalledOnce()
  edit('latest')
  await act(async () => finish(jsonResponse(record)))
  expect(note()).toHaveProperty('value', 'latest')
  fireEvent.click(document.querySelector(`[role="tab"][data-tab-id="${card.id}"]`)!)
  expect(note()).toHaveProperty('value', '')
  expect(hasUnsentInput()).toBe(true)
  view.unmount()
  client.setQueryData(detail, { ...both, cards: [{ ...other, phase: cardPhaseSchema.enum.cleared }] })
  expect(hasUnsentInput()).toBe(false)
  expect(read).toHaveBeenCalledOnce()
})

it('does not confirm absence for a reverted edit', () => {
  const { open, client } = page()
  const read = serveDetails(() => jsonResponse(record))
  const view = open()
  edit('temporary')
  edit('')
  view.unmount()
  client.setQueryData(list, [])
  expect(read).not.toHaveBeenCalled()
})

it('ignores a confirmation that lands after a switch of the active host', async () => {
  const { open, client } = page()
  let finish!: (value: Response) => void
  serveDetails(() => new Promise(resolve => { finish = resolve }))
  const view = open()
  edit('local')
  view.unmount()
  client.setQueryData(list, [])
  initHostContext({ pathname: '/h/remote/tools' })
  try {
    await act(async () => finish(jsonResponse(record)))
    expect(hasUnsentInput()).toBe(true)
    const remote = open()
    expect(note()).toHaveProperty('value', '')
    remote.unmount()
  } finally {
    resetHostContextForTests()
  }
  open()
  expect(note()).toHaveProperty('value', 'local')
  edit('')
})
