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

it('keeps fields, a custom value and the engine pick through the whole Needs you page and back', () => {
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
  expect(hasUnsentInput()).toBe(false)
})

it('prunes only confirmed closures even with no view, never mixing hosts or tasks', () => {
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
  client.setQueryData(hostRunDetailKey('remote', 'project', record.id), record)
  const reopened = open()
  expect(note()).toHaveProperty('value', 'local')
  reopened.unmount()
  const cleared = open(run, false, 'remote')
  expect(note()).toHaveProperty('value', '')
  cleared.unmount()
  client.setQueryData(workspaceQueryKeys.runsIndex, { runs: [], truncated: [] })
  expect(hasUnsentInput()).toBe(false)
})

it.each(['submit', 'dismiss', 'failure'])('settles only the original draft after a late %s', async action => {
  const { open, client, stack } = page()
  let finish!: (response: Response) => void
  const send = vi.fn(() => new Promise<Response>(resolve => { finish = resolve }))
  routes = installApiRoutes([{ method: 'POST', path: /\/cards\//, respond: send }])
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
  expect(hasUnsentInput()).toBe(false)
})

it('keeps an unapplied custom value without turning the existing choice into custom text', () => {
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
  expect(hasUnsentInput()).toBe(false)
})

it('drops one closed card and retains the other when the project list refreshes', () => {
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
  client.setQueryData(queryKeys.runs.list('project'), [toRunSummary(run)])
  const reopened = open(both)
  select(other.id)
  expect(note()).toHaveProperty('value', '')
  select(card.id)
  expect(note()).toHaveProperty('value', 'first')
  reopened.unmount()
  client.setQueryData(queryKeys.runs.list('project'), [])
  expect(hasUnsentInput()).toBe(false)
})

it.each(['workspace', 'hosts', 'project'])('keeps workers missing from the %s list until a detail read confirms closure', source => {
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
  const back = open(worker, false, hostId)
  expect(note()).toHaveProperty('value', 'child')
  back.unmount()
  const key = hostId ? hostRunDetailKey(hostId, 'project', run.id) : queryKeys.runs.detail(run.id, 'project')
  client.setQueryData(key, { ...worker, cards: [] })
  expect(hasUnsentInput()).toBe(false)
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
