import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { cockpitSettingsReadSchema, type CockpitSettingsSection } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { healthPayloadSchema } from '@/api/health-payload'
import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import { createQueryClient } from '@/api/query-client'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { useHostHealth } from '@/lib/capabilities'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { AppRoutes, matchProjectRoute, pageTitleContext } from '@/routes'
import { chooseOption } from '@/test/option-select.testkit'

const sample: Extract<CockpitSettingsSection, { kind: 'fields' }> = {
  id: 'sample', kind: 'fields', scope: 'global', title: 'Sample', description: 'Sample settings.', order: 10, icon: 'Bell',
  readRoute: '/api/v1/sample', writeRoute: '/api/v1/sample/save', writeMethod: 'PATCH',
  fields: [
    { id: 'active', type: 'toggle', label: 'Active', hint: 'Use it.' },
    { id: 'mode', type: 'select', label: 'Mode', hint: 'Choose one.', options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }] },
    { id: 'count', type: 'number', label: 'Count', hint: 'How many.', min: 0.5, max: 5, integer: true, required: true },
    { id: 'limit', type: 'number', label: 'Limit', hint: 'Optional.', min: 1, max: 5 },
    { id: 'note', type: 'text', label: 'Note', hint: 'What to say.', maxLength: 10, advanced: true, multiline: true },
  ],
}
const health = { version: 'test', repoRoot: null, repo: null, checks: [], defaultRunner: 'claude', forge: null, projects: [], bootProject: 'boot', capabilities: {} }

afterEach(() => { cleanup(); resetToasts(); vi.unstubAllGlobals() })

function openSection(admin = false, values: unknown = { active: false, mode: 'a', count: 2 }, fields = sample.fields) {
  const state = { values, delayedRead: undefined as Promise<Response> | undefined, refetch: () => client.invalidateQueries({ queryKey: ['plugin-settings'] }), status: 200, grant: true, refreshes: 0, writes: [] as unknown[] }
  const client = createQueryClient()
  const payload = () => ({ ...health, capabilities: { settingsAdmin: state.grant, remoteSettingsAdmin: state.grant },
    cockpitSettingsSections: [{ ...sample, fields, requiresSettingsAdmin: admin }] })
  client.setQueryData(queryKeys.health, payload())
  client.setQueryData(workspaceQueryKeys.projects, { projects: [], bootProject: 'boot', projectsDir: '/work' })
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (path === '/api/v1/health') { state.refreshes++; return Response.json(payload()) }
    if (path === sample.readRoute) return state.delayedRead ?? Response.json({ values: state.values })
    if (path === sample.writeRoute && init?.method === 'PATCH') {
      state.writes.push(JSON.parse(String(init.body)))
      return Response.json({ error: 'Refused' }, { status: state.status })
    }
    return new Promise<never>(() => {})
  })
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/settings/global/sample']}><AppRoutes /><Toaster /></MemoryRouter></QueryClientProvider>)
  return state
}

it('keeps folded drafts through instant saves, validates, retains failed writes and discards to the last success', async () => {
  const state = openSection()
  const count = await screen.findByLabelText('Count')
  fireEvent.input(count, { target: { value: '6' } })
  const save = () => screen.getByRole('button', { name: 'Save' })
  expect(save().matches(':disabled')).toBe(true)
  fireEvent.input(count, { target: { value: '3' } })
  const fold = screen.getByText('More options')
  fireEvent.click(fold)
  fireEvent.input(screen.getByLabelText('Note'), { target: { value: 'hello' } })
  fireEvent.click(fold)
  fireEvent.click(screen.getByRole('switch'))
  await screen.findByText('Saved')
  await chooseOption('Mode', 'Beta')
  await waitFor(() => expect(state.writes).toEqual([{ values: { active: true } }, { values: { mode: 'b' } }]))
  state.status = 400
  fireEvent.click(save())
  await screen.findByText('Refused')
  expect((count as HTMLInputElement).value).toBe('3')
  state.status = 200
  fireEvent.click(save())
  await screen.findByText('All changes saved')
  expect(state.writes.at(-1)).toEqual({ values: { count: 3, note: 'hello' } })
  fireEvent.input(count, { target: { value: '4' } })
  fireEvent.click(screen.getByText('Discard'))
  expect((count as HTMLInputElement).value).toBe('3')
})

it('reverts a refused toggle, refreshes the grant on 409 and disables the open form', async () => {
  const state = openSection(true)
  const toggle = await screen.findByRole('switch')
  expect(screen.getByRole('note').textContent).toContain('Remote settings administration is on')
  const initial = state.refreshes
  expect(initial).toBeGreaterThan(0)
  state.grant = false
  state.status = 409
  fireEvent.click(toggle)
  await screen.findByText('Refused')
  await screen.findByText(/remote-settings enable/)
  expect(state.refreshes).toBeGreaterThan(initial)
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  expect(toggle.matches(':disabled')).toBe(true)
  expect(screen.getByLabelText('Count').matches(':disabled')).toBe(true)
})

it('rejects undeclared or mistyped read values instead of rendering a writable form', async () => {
  openSection(false, { active: 'false', other: true })
  await screen.findByRole('alert')
  expect(screen.queryByRole('switch')).toBeNull()
})

it('accepts only scoped handler paths and uses registered project routes and titles', () => {
  const project = { ...sample, scope: 'project' as const, readRoute: '/api/v1/p/:projectId/sample', writeRoute: '/api/v1/p/:projectId/sample/save' }
  for (const writeRoute of ['/api/v1/workspace/config', '/api/v1/hosts/h/api/v1/sample', '/api/v1/../sample', '//example.org', project.writeRoute]) {
    expect(healthPayloadSchema.safeParse({ ...health, cockpitSettingsSections: [{ ...sample, writeRoute }] }).success).toBe(false)
  }
  const path = '/p/boot/settings/sample'
  expect(matchProjectRoute(path, [], [project])?.pattern).toBe('/settings/sample')
  expect(matchProjectRoute(path, [], [sample])).toBeNull()
  expect(pageTitleContext(path, [], [], [project]).pageLabel).toBe('Settings / Sample')
  expect(pageTitleContext('/settings/global/sample', [], [], [sample]).pageLabel).toBe('Settings / Sample')
})

it('blocks incomplete optional numbers but saves an intentional clear even when both input events report empty', async () => {
  const state = openSection(false, { limit: 3 })
  const input = await screen.findByLabelText('Limit')
  // DOM emulators do not implement the number editor's incomplete '-' or '1e' state.
  const validity = { badInput: true }
  Object.defineProperty(input, 'validity', { value: validity })
  fireEvent.input(input, { target: { value: '' } })
  expect(screen.getByText('Enter a valid number.')).toBeTruthy()
  const save = screen.getByRole('button', { name: 'Save' })
  expect(save.matches(':disabled')).toBe(true)
  expect(state.writes).toEqual([])
  validity.badInput = false
  fireEvent.input(input, { target: { value: '' } })
  expect(screen.queryByText('Enter a valid number.')).toBeNull()
  fireEvent.click(save)
  await screen.findByText('All changes saved')
  expect(state.writes).toEqual([{ values: { limit: null } }])
})

it('refreshes saved fields and Discard on reconnect without overwriting dirty drafts', async () => {
  const state = openSection()
  const count = await screen.findByLabelText<HTMLInputElement>('Count')
  const limit = screen.getByLabelText<HTMLInputElement>('Limit')
  fireEvent.input(count, { target: { value: '3' } })
  fireEvent.input(limit, { target: { value: '4' } })
  fireEvent.input(limit, { target: { value: '' } })
  state.values = { active: true, count: 5, limit: 2 }
  await state.refetch()
  await waitFor(() => expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true'))
  expect(limit.value).toBe('2')
  expect(count.value).toBe('3')
  fireEvent.click(screen.getByText('Discard'))
  expect(count.value).toBe('5')
  expect(state.writes).toEqual([])
})

it('ignores a stale read that completes after a successful save', async () => {
  const state = openSection()
  const count = await screen.findByLabelText<HTMLInputElement>('Count')
  let finish!: (response: Response) => void
  state.delayedRead = new Promise(resolve => { finish = resolve })
  const refetch = state.refetch()
  fireEvent.input(count, { target: { value: '4' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await screen.findByText('All changes saved')
  finish(Response.json({ values: { count: 2 } }))
  await refetch
  fireEvent.input(count, { target: { value: '3' } })
  fireEvent.click(screen.getByText('Discard'))
  expect(count.value).toBe('4')
})

it('accepts large fractional step counts without accepting off-grid reads', () => {
  const schema = cockpitSettingsReadSchema([{ id: 'amount', type: 'number', label: 'Amount', hint: 'Total.', min: 0, max: 1_000_000, step: 0.001 }])
  const accepts = (amount: number) => schema.safeParse({ values: { amount } }).success
  expect(accepts(999999.999)).toBe(true)
  expect(accepts(999999.9995)).toBe(false)
})

it('steps from a fractional minimum to whole values and accepts manual integer entry', async () => {
  const state = openSection(false, { count: 1 })
  const count = await screen.findByLabelText<HTMLInputElement>('Count')
  count.stepUp()
  expect(count.value).toBe('2')
  count.stepUp()
  expect(count.value).toBe('3')
  fireEvent.input(count, { target: { value: '4' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await screen.findByText('All changes saved')
  expect(state.writes).toEqual([{ values: { count: 4 } }])
})

const whole = { id: 'count', type: 'number', label: 'Count', hint: 'How many.', integer: true } as const

it.each([
  { min: 0.5, max: 5, step: 0.5, first: 1, next: 2, last: 5 },
  { min: -3.5, max: 5.9, step: 1.5, first: -2, next: 1, last: 4 },
  { min: 0.2, max: 7, step: 0.6, first: 2, next: 5, last: 5 },
  { min: -5, max: 3.5, step: 2, first: -5, next: -3, last: 3 },
  { min: 1e-7, max: 2, step: 1e-7, first: 1, next: 2, last: 2 },
])('steps only between whole grid points from $min by $step', async ({ min, max, step, first, next, last }) => {
  const state = openSection(false, { count: first }, [{ ...whole, min, max, step }])
  const input = await screen.findByLabelText<HTMLInputElement>('Count')
  expect([input.min, input.max]).toEqual([String(first), String(last)])
  input.stepUp()
  expect(input.valueAsNumber).toBe(next)
  input.stepDown()
  expect(input.valueAsNumber).toBe(first)
  fireEvent.input(input, { target: { value: String(first + 0.5) } })
  const save = screen.getByRole('button', { name: 'Save' })
  expect(save.matches(':disabled')).toBe(true)
  fireEvent.input(input, { target: { value: String(last) } })
  fireEvent.click(save)
  await waitFor(() => expect(state.writes).toEqual([{ values: { count: last } }]))
})

it('bounds a single point and leaves an impossible grid empty without offering invalid steps', async () => {
  openSection(false, {}, [
    { ...whole, min: 0.5, max: 2.5, step: 1.5 },
    { ...whole, id: 'other', label: 'Other', min: 0.5, max: 1e12, step: 1 },
  ])
  const input = await screen.findByLabelText<HTMLInputElement>('Count')
  expect([input.min, input.max]).toEqual(['2', '2'])
  const other = screen.getByLabelText<HTMLInputElement>('Other')
  expect(other.step).toBe('any')
  expect(fireEvent.keyDown(other, { key: 'ArrowUp' })).toBe(false)
  fireEvent.input(other, { target: { value: '1' } })
  expect(screen.getByRole('button', { name: 'Save' }).matches(':disabled')).toBe(true)
  fireEvent.input(other, { target: { value: '' } })
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
})

it('bounds embedded settings to General and rejects global paths and malformed component references in health', () => {
  const field = { id: 'embedded', order: 0, section: 'project-general', kind: 'component', componentId: 'editor' }
  const accepts = (item: unknown) => healthPayloadSchema.safeParse({ ...health, cockpitSettingsFields: [item] }).success
  expect(accepts(field)).toBe(true)
  expect(accepts({ ...field, section: 'skills' })).toBe(false)
  expect(accepts({ ...field, componentId: '../other' })).toBe(false)
  expect(accepts({ ...field, kind: 'fields', readRoute: '/api/v1/sample', writeRoute: '/api/v1/sample/save', writeMethod: 'PATCH', fields: sample.fields, componentId: undefined })).toBe(false)
})

vi.mock('../plugin-screens/plugin-component-host', async () => {
  const { useSettingsDraft } = await import('./settings-save-bar')
  const { useState } = await import('react')
  return { PluginComponentHost({ projectId, place }: { projectId: string | null; place: string }) {
    const [value, set] = useState('')
    useSettingsDraft({ dirty: !!value, discard: () => set(''), save: async () => {
      const { ApiError } = await import('@/api/client-core')
      throw new ApiError(409, 'Denied')
    } })
    return <input aria-label={`${place}:${projectId}`} value={value} onChange={event => set(event.target.value)} />
  } }
})

it('keeps a denied component draft for Discard and refreshes the grant after a rejected save', async () => {
  const client = createQueryClient()
  const section = { id: 'editor', scope: 'global', title: 'Editor', description: 'Edit.', icon: 'Bell', order: 0,
    kind: 'component', componentId: 'editor', requiresSettingsAdmin: true }
  let grant = true
  const payload = () => ({ ...health, cockpitSettingsSections: [section], capabilities: { settingsAdmin: grant, remoteSettingsAdmin: grant } })
  client.setQueryData(queryKeys.health, payload())
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => String(input) === '/api/v1/health' ? Response.json(payload()) : new Promise<never>(() => {}))
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/settings/global/editor']}><AppRoutes /></MemoryRouter></QueryClientProvider>)
  const input = await screen.findByLabelText<HTMLInputElement>('settings-section:null')
  expect(document.querySelector('[data-slot="remote-settings-notice"]')).toBeTruthy()
  fireEvent.change(input, { target: { value: 'draft' } })
  grant = false
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(input.matches(':disabled')).toBe(true))
  expect(input.value).toBe('draft')
  expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
  expect(input.value).toBe('')
})


it('retains cached fields only on the same host', () => {
  const cached = healthPayloadSchema.parse({ ...health, cockpitSettingsFields: [
    { id: 'editor', kind: 'component', componentId: 'editor', section: 'project-general', order: 0 },
  ] })
  const { result, rerender } = renderHook(({ loaded }) => useHostHealth(loaded ? cached as Parameters<typeof useHostHealth>[0] : undefined),
    { initialProps: { loaded: true } })
  rerender({ loaded: false })
  expect(result.current?.cockpitSettingsFields).toHaveLength(1)
  try {
    initHostContext({ pathname: '/h/other/' })
    rerender({ loaded: false })
    expect(result.current).toBeUndefined()
  } finally { resetHostContextForTests() }
})
