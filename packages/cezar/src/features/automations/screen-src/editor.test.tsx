import { renderWithCockpitKit, cssRules, hasUnsentInput, type CockpitTestOptions } from '@hearsay-tools/squawk/cockpit-kit/test'
import css from './automations.css?raw'
import { productCommand } from '@hearsay-tools/squawk/cockpit-kit'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AutomationDefinition } from '@hearsay-tools/squawk/plugin/contract/automations'
import { AutomationEditor } from './editor'

beforeEach(() => { vi.useFakeTimers({ now: new Date('2026-07-15T10:00:00Z'), toFake: ['Date'] }) })

// Radix's Switch and the composer pills measure themselves; jsdom has no ResizeObserver.
beforeEach(() => { vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }) })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

type Call = { path: string; method: string; body: unknown }
let onPluginApi: NonNullable<CockpitTestOptions['onPluginApi']>
function stubWrites(write: (call: Call) => Response) {
  const calls: Call[] = []
  onPluginApi = ({ url: path, method, body }) => {
    if (method === 'GET') return { records: [] }
    const call = { path, method, body }
    calls.push(call)
    return write(call)
  }
  return calls
}

const forgeOk = { available: true }
const saved = { automation: { id: 'new1' } }
function mount(
  props: Partial<React.ComponentProps<typeof AutomationEditor>> = {},
  capabilities: Record<string, boolean> | 'unseeded' = { workers: true, conversations: true },
) {
  const onSaved = vi.fn()
  renderWithCockpitKit(<AutomationEditor forge={forgeOk} timeZone="Europe/Warsaw" onSaved={onSaved} {...props} />, {
    ...(capabilities === 'unseeded' ? {} : { capabilities }),
    workflows: { workflows: [{ name: 'quick-task', description: '', steps: [] }] },
    runners: { runners: [{ id: 'claude', pickerLabel: 'claude', models: { suggested: [], retired: [] } }] },
    onPluginApi,
  })
  return onSaved
}
const fill = () => {
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Weekly digest' } })
  fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Summarise the week' } })
}

it('starts completion switches off and sends both opt-ins on create', async () => {
  const calls = stubWrites(() => json(saved, 201))
  const onSaved = mount()
  fill()
  for (const name of ['Archive when Done', 'Auto-merge PR']) {
    const control = screen.getByRole('switch', { name })
    expect(control.getAttribute('aria-checked')).toBe('false')
    expect(control.getAttribute('aria-describedby')).toBeTruthy()
    fireEvent.click(control)
  }
  fireEvent.click(screen.getByRole('button', { name: 'Save paused' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalled())
  expect(calls.find(call => call.method === 'POST')?.body).toMatchObject({ task: { archiveWhenDone: true, autoMergePr: true } })
})

it('allows turning completion switches off for future automation tasks', async () => {
  const automation: AutomationDefinition = {
    id: 'flags', revision: 1, name: 'Ship', kind: 'schedule', enabled: false, schedule: { type: 'daily' },
    task: { prompt: 'Ship', archiveWhenDone: true, autoMergePr: true }, createdAt: '', updatedAt: '',
  }
  const calls = stubWrites(() => json({ automation }))
  const onSaved = mount({ automation })
  expect(screen.getByText(/Existing tasks keep their settings/)).toBeTruthy()
  for (const name of ['Archive when Done', 'Auto-merge PR']) {
    const control = screen.getByRole('switch', { name })
    expect(control.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(control)
  }
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalled())
  expect(calls.find(call => call.method === 'PUT')?.body).toMatchObject({ task: { archiveWhenDone: false, autoMergePr: false } })
})

it('starts task access on and sends an explicit off on create (hearsay-tools/cezarion#2784)', async () => {
  const calls = stubWrites(() => json(saved, 201))
  const onSaved = mount()
  fill()
  expect(screen.getByRole('group', { name: 'Task access' })).toBeTruthy()
  for (const name of [`Allow Squawk workers`, 'Allow task messaging']) {
    const control = screen.getByRole('switch', { name })
    expect(control.getAttribute('aria-checked')).toBe('true')
    expect(control.getAttribute('aria-describedby')).toBeTruthy()
  }
  fireEvent.click(screen.getByRole('switch', { name: `Allow Squawk workers` }))
  fireEvent.click(screen.getByRole('button', { name: 'Save paused' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalled())
  const body = calls.find(call => call.method === 'POST')?.body as { task: Record<string, unknown> } | undefined
  const task = body?.task
  expect(task).toMatchObject({ allowWorkers: false })
  expect(task).not.toHaveProperty('allowMessaging')
})

it('turns task access back on for an automation saved with it off', async () => {
  const automation: AutomationDefinition = {
    id: 'access', revision: 1, name: 'Ship', kind: 'schedule', enabled: false, schedule: { type: 'daily' },
    task: { prompt: 'Ship', allowWorkers: false, allowMessaging: false }, createdAt: '', updatedAt: '',
  }
  const calls = stubWrites(() => json({ automation }))
  const onSaved = mount({ automation })
  for (const name of [`Allow Squawk workers`, 'Allow task messaging']) {
    const control = screen.getByRole('switch', { name })
    expect(control.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(control)
  }
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalled())
  expect(calls.find(call => call.method === 'PUT')?.body).toMatchObject({ task: { allowWorkers: true, allowMessaging: true } })
})

it('preserves inherited task access on unrelated edits without freezing project defaults', async () => {
  const automation: AutomationDefinition = {
    id: 'inherited-access', revision: 1, name: 'Ship', kind: 'schedule', enabled: false, schedule: { type: 'daily' },
    task: { prompt: 'Ship' }, createdAt: '', updatedAt: '',
  }
  const calls = stubWrites(() => json({ automation }))
  const onSaved = mount({ automation })
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Ship renamed' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalled())
  const task = (calls.find(call => call.method === 'PUT')?.body as { task: Record<string, unknown> } | undefined)?.task
  expect(task).not.toHaveProperty('allowWorkers')
  expect(task).not.toHaveProperty('allowMessaging')
})

it('inherits selected workflow task-access defaults and shows workflow delegation summary', async () => {
  const calls = stubWrites(() => json(saved, 201))
  const onSaved = vi.fn()
  const automation: AutomationDefinition = {
    id: 'wf-inherit', revision: 1, name: 'Campaign', kind: 'schedule', enabled: false, schedule: { type: 'daily' },
    task: { prompt: 'Run epic', workflow: 'epic-campaign' }, createdAt: '', updatedAt: '',
  }
  renderWithCockpitKit(<AutomationEditor automation={automation} forge={forgeOk} timeZone="Europe/Warsaw" onSaved={onSaved} />, {
    capabilities: { workers: true, conversations: true },
    config: {
      configPath: '/repo/.ai/squawk/config.json',
      archiveOnMerge: null,
      effectiveArchiveOnMerge: false,
      archiveOnMergeSource: 'default',
      baseBranch: null,
      defaultRunner: 'claude',
      systemPrompt: null,
      defaultModels: {},
      modelsLocked: false,
      maxParallel: 3,
      memoryLimitMb: null,
      worktreeRetention: 10,
      liveTitleUpdates: null,
      reviewGate: null,
      worktreeSetup: null,
      worktreeSetupIssue: null,
      worktreeTeardown: null,
      worktreeTeardownIssue: null,
      allowWorkers: false,
      effectiveAllowWorkers: false,
      allowMessaging: true,
      effectiveAllowMessaging: true,
      spawnGrant: null,
      effectiveSpawnGrant: { kinds: ['owned-isolated', 'shared'], live: 32, children: { kinds: ['shared'], live: 1 } },
    },
    workflows: {
      workflows: [
        { name: 'quick-task', description: '', steps: [] },
        {
          name: 'epic-campaign',
          description: 'Campaign',
          allowWorkers: true,
          allowMessaging: false,
          spawnGrant: {
            kinds: ['owned-isolated', 'shared'],
            live: 10,
            children: { kinds: ['owned-isolated', 'shared'], live: 3, children: { kinds: ['shared'], live: 1 } },
          },
          steps: [],
        },
      ],
    },
    runners: { runners: [{ id: 'claude', pickerLabel: 'claude', models: { suggested: [], retired: [] } }] },
    onPluginApi,
  })
  expect(screen.getByRole('switch', { name: 'Allow Squawk workers' }).getAttribute('aria-checked')).toBe('true')
  expect(screen.getByRole('switch', { name: 'Allow task messaging' }).getAttribute('aria-checked')).toBe('false')
  expect(document.querySelector('[data-slot="workflow-delegation-summary"]')?.textContent).toBe(
    'Workflow delegation: 3 hops · Root → L1 → L2 → L3',
  )
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalled())
  const task = (calls.find(call => call.method === 'PUT')?.body as { task: Record<string, unknown> } | undefined)?.task
  expect(task).not.toHaveProperty('allowWorkers')
  expect(task).not.toHaveProperty('allowMessaging')
})

it.each<{
  label: string
  capabilities: Record<string, boolean> | 'unseeded'
  showWorkers: boolean
  showMessaging: boolean
  showGroup: boolean
}>([
  { label: 'workers absent alone', capabilities: { conversations: true }, showWorkers: false, showMessaging: true, showGroup: true },
  { label: 'conversations absent alone', capabilities: { workers: true }, showWorkers: true, showMessaging: false, showGroup: true },
  { label: 'both absent', capabilities: {}, showWorkers: false, showMessaging: false, showGroup: false },
  { label: 'both disabled', capabilities: { workers: false, conversations: false }, showWorkers: false, showMessaging: false, showGroup: false },
  { label: 'health unknown', capabilities: 'unseeded', showWorkers: false, showMessaging: false, showGroup: false },
])('gates task access switches when $label and preserves saved off grants on save (hearsay-tools/squawk#4810)', async ({ capabilities, showWorkers, showMessaging, showGroup }) => {
  const automation: AutomationDefinition = {
    id: 'access-hidden', revision: 2, name: 'Ship', kind: 'schedule', enabled: false, schedule: { type: 'daily' },
    task: { prompt: 'Ship', allowWorkers: false, allowMessaging: false }, createdAt: '', updatedAt: '',
  }
  const calls = stubWrites(() => json({ automation }))
  const onSaved = mount({ automation }, capabilities)
  expect(screen.queryByRole('group', { name: 'Task access' }) !== null).toBe(showGroup)
  expect(screen.queryByRole('switch', { name: 'Allow Squawk workers' }) !== null).toBe(showWorkers)
  expect(screen.queryByRole('switch', { name: 'Allow task messaging' }) !== null).toBe(showMessaging)
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalled())
  expect(calls.find(call => call.method === 'PUT')?.body).toMatchObject({ task: { allowWorkers: false, allowMessaging: false } })
})

it('saves the explicit existing-items choice for a GitHub automation', async () => {
  const calls = stubWrites(() => json(saved, 201))
  const onSaved = mount()
  fill()
  fireEvent.click(screen.getByRole('button', { name: 'When GitHub changes' }))
  const history = screen.getByRole('switch', { name: 'Include existing items' })
  expect(history.getAttribute('aria-checked')).toBe('false')
  fireEvent.click(history)
  expect(screen.getAllByText(/Existing matches within the lookback/).length).toBeGreaterThan(0)
  fireEvent.click(screen.getByRole('button', { name: 'Save paused' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalled())
  expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({ filters: { includeExisting: true, lookbackDays: 7, maxRecords: 25 } })
})

it('restores a saved history choice and allows turning it off while editing', async () => {
  const calls = stubWrites(() => json(saved))
  const automation: AutomationDefinition = {
    id: 'history', name: 'Review', revision: 3, kind: 'github', enabled: true,
    events: ['issue.opened'], intervalSeconds: 300,
    filters: { includeExisting: true, lookbackDays: 7, maxRecords: 25 },
    task: { prompt: 'Review {{github.url}}' }, createdAt: '', updatedAt: '',
  }
  const onSaved = mount({ automation })
  const history = screen.getByRole('switch', { name: 'Include existing items' })
  expect(history.getAttribute('aria-checked')).toBe('true')
  fireEvent.click(history)
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalled())
  expect(calls.find((call) => call.method === 'PUT')?.body).toMatchObject({ enabled: true, expectedRevision: 3, filters: { includeExisting: false } })
})

it('saves a weekly schedule paused and shows five previewed runs', async () => {
  const calls = stubWrites(() => json(saved, 201))
  const onSaved = mount()
  fill()
  fireEvent.click(screen.getByRole('button', { name: 'Weekly' }))
  fireEvent.click(screen.getByRole('button', { name: 'Wed' }))
  fireEvent.change(screen.getByLabelText('Hour'), { target: { value: '07' } })
  fireEvent.change(screen.getByLabelText('Minute'), { target: { value: '30' } })
  expect(screen.getByRole('button', { name: 'Wed' }).getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByText('30 7 * * 3')).not.toBeNull()
  expect(within(screen.getByRole('list', { name: 'Next 5 runs' })).getAllByRole('listitem')).toHaveLength(5)
  fireEvent.click(screen.getByRole('button', { name: 'Save paused' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalled())
  const post = calls.find((call) => call.method === 'POST')
  expect(post?.path).toMatch(/\/automations$/)
  expect(post?.body).toMatchObject({
    name: 'Weekly digest', kind: 'schedule', enable: false,
    schedule: { type: 'weekly', hour: 7, minute: 30, day: 3 },
    task: { prompt: 'Summarise the week', workflow: 'quick-task', autonomous: true },
  })
  expect(post?.body).not.toHaveProperty('events')
})

it('lays the five Repeat shapes out as two full phone rows, 3 + 2 (hearsay-tools/squawk#5123)', () => {
  stubWrites(() => json(saved, 201))
  mount()
  const repeat = screen.getByRole('group', { name: 'Repeat' })
  expect(repeat.getAttribute('data-slot')).toBe('schedule-repeat')
  expect(within(repeat).getAllByRole('button').map((button) => button.textContent)).toEqual(['Every day', 'Weekdays', 'Weekly', 'Every N hours', 'Once'])
  const phone = cssRules(css)
    .filter((rule) => rule.at.includes('@media (width < 40rem)') && rule.selector.includes("[data-slot='schedule-repeat']"))
  const declarations = (suffix: string) => phone.find((rule) => rule.selector.replace(/\s+/g, '').endsWith(suffix))?.declarations
  expect(declarations("[data-slot='schedule-repeat']")).toMatchObject({ display: 'grid', 'grid-template-columns': 'repeat(6, minmax(0, 1fr))', width: '100%' })
  expect(declarations('>*')).toEqual({ 'grid-column': 'span 2' })
  expect(declarations('>:nth-child(n+4)')).toEqual({ 'grid-column': 'span 3' })
})

it('an out-of-range hour is marked invalid and blocks Save until it is fixed', async () => {
  // Typing "24" over "02" must not leave the field reading 24 while the draft keeps 2: pressing
  // Save (or Enter) before blur would then save 02:00, a time nobody typed.
  const calls = stubWrites(() => json(saved, 201))
  const onSaved = mount()
  fill()
  const hour = screen.getByLabelText('Hour') as HTMLInputElement
  fireEvent.change(hour, { target: { value: '2' } })
  expect(hour.getAttribute('aria-invalid')).not.toBe('true')
  fireEvent.change(hour, { target: { value: '24' } })
  expect(hour.getAttribute('aria-invalid')).toBe('true')
  expect(screen.getByText('Hour must be 00–23.')).not.toBeNull()
  fireEvent.submit(hour.form!)
  fireEvent.click(screen.getByRole('button', { name: 'Save paused' }))
  expect(calls).toEqual([])
  expect(onSaved).not.toHaveBeenCalled()
  fireEvent.change(hour, { target: { value: '23' } })
  expect(hour.getAttribute('aria-invalid')).not.toBe('true')
  fireEvent.click(screen.getByRole('button', { name: 'Save paused' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalled())
  // A save the invalid hour let through would have gone out first, on the same path.
  const posts = calls.filter((call) => call.method === 'POST')
  expect(posts).toHaveLength(1)
  expect(posts[0]?.body).toMatchObject({ schedule: { hour: 23 } })
  expect(onSaved).toHaveBeenCalledTimes(1)
})

it('offers Save and enable once the enable switch is on', async () => {
  const calls = stubWrites(() => json(saved, 201))
  const onSaved = mount()
  fill()
  fireEvent.click(screen.getByRole('switch', { name: 'Enable after saving' }))
  fireEvent.click(screen.getByRole('button', { name: 'Save and enable' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalled())
  expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({ enable: true })
})

it('switching to GitHub is disabled with the forge reason when unavailable, and the schedule form still saves', async () => {
  const calls = stubWrites(() => json(saved, 201))
  const onSaved = mount({ forge: { available: false, reason: 'No GitHub remote configured.' } })
  const github = screen.getByRole('button', { name: 'When GitHub changes' }) as HTMLButtonElement
  expect(github.disabled).toBe(true)
  expect(screen.getByText('GitHub unavailable · No GitHub remote configured.')).not.toBeNull()
  fireEvent.click(github)
  expect(screen.getByRole('button', { name: 'On a schedule' }).getAttribute('aria-pressed')).toBe('true')
  fill()
  fireEvent.click(screen.getByRole('button', { name: 'Save paused' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalled())
  expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({ kind: 'schedule' })
})

it('a 400 renders under the section and keeps the draft', async () => {
  let attempt = 0
  stubWrites(() => (attempt++ === 0 ? json({ error: 'Prompt uses an unknown placeholder {{nope}}.' }, 400) : json(saved, 201)))
  const onSaved = mount({ forge: { available: false, reason: 'No GitHub remote configured.' } })
  fill()
  fireEvent.click(screen.getByRole('button', { name: 'Save paused' }))
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('unknown placeholder')
  expect(within(screen.getByRole('group', { name: 'What to run' })).getByRole('alert')).toBe(alert)
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Weekly digest')
  expect((screen.getByLabelText('Prompt') as HTMLTextAreaElement).value).toBe('Summarise the week')
  expect(onSaved).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Save paused' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalled())
})

it('puts the run, completion, access and enable switches in the right rail, ahead of Next 5 runs (hearsay-tools/squawk#4449)', () => {
  stubWrites(() => json({}))
  mount()
  const execution = screen.getByRole('group', { name: 'Execution settings' })
  const rail = execution.closest('aside')!
  expect(rail).not.toBeNull()
  expect(rail.firstElementChild).toBe(execution)
  expect(execution.compareDocumentPosition(within(rail).getByRole('list', { name: 'Next 5 runs' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  for (const name of ['Autonomous', 'Archive when Done', 'Auto-merge PR', 'Allow Squawk workers', 'Allow task messaging', 'Enable after saving']) {
    expect(within(execution).getByRole('switch', { name })).toBeTruthy()
  }
  expect(within(screen.getByRole('group', { name: 'What to run' })).queryAllByRole('switch')).toHaveLength(0)
  expect(screen.queryByRole('group', { name: 'Enable' })).toBeNull()
})

it('an autonomous refusal renders under Execution settings', async () => {
  stubWrites(() => json({ error: 'autonomous must be a boolean' }, 400))
  mount()
  fill()
  fireEvent.click(screen.getByRole('button', { name: 'Save paused' }))
  const alert = await screen.findByRole('alert')
  expect(within(screen.getByRole('group', { name: 'Execution settings' })).getByRole('alert')).toBe(alert)
})

const stored = {
  id: 'a1', revision: 4, name: 'Digest', description: '', kind: 'schedule', enabled: false, schedule: { type: 'daily', hour: 4, minute: 0 },
  task: { prompt: 'Go', workflow: 'quick-task' }, createdAt: '', updatedAt: '',
} as AutomationDefinition

it('saves a stored variant automation as one task without the retired key', async () => {
  let persisted: AutomationDefinition | undefined
  stubWrites((call) => {
    persisted = { ...stored, ...(call.body as object) }
    return json({ automation: persisted })
  })
  const onSaved = mount({ automation: { ...stored, task: { ...stored.task, variants: 2 } } })
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalled())
  expect(persisted?.task).toMatchObject({ prompt: 'Go' })
  expect(persisted?.task).not.toHaveProperty('variants')
})

it('a 409 shows the reload action and keeps the typed name', async () => {
  stubWrites(() => json({ error: 'automation revision conflict' }, 409))
  const onReload = vi.fn()
  const onSaved = mount({ automation: stored, onReload })
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed locally' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Edited elsewhere — reload to see the latest version')
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Renamed locally')
  fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
  expect(onReload).toHaveBeenCalled()
  expect(onSaved).not.toHaveBeenCalled()
})

it('saves an edit with the revision it read, then enables a paused automation through the enable route', async () => {
  const calls = stubWrites(() => json({ automation: stored }))
  const onSaved = mount({ automation: stored })
  fireEvent.click(screen.getByRole('switch', { name: 'Enabled' }))
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalled())
  const put = calls.find((call) => call.method === 'PUT')
  expect(put?.path).toMatch(/\/automations\/a1$/)
  expect(put?.body).toMatchObject({ expectedRevision: 4, enabled: false, kind: 'schedule' })
  expect(calls.some((call) => call.path.endsWith('/a1/enable'))).toBe(true)
})

it('a failed enable step renders under Execution settings', async () => {
  stubWrites((call) => (call.path.endsWith('/enable') ? json({ error: 'Preview the poll first.' }, 409) : json({ automation: stored })))
  mount({ automation: stored })
  fireEvent.click(screen.getByRole('switch', { name: 'Enabled' }))
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Preview the poll first.')
  expect(within(screen.getByRole('group', { name: 'Execution settings' })).getByRole('alert')).toBe(alert)
})

it('places Delete after the rail, so a one-column page ends with it', () => {
  stubWrites(() => json({}))
  mount({ automation: stored })
  const rail = screen.getByRole('group', { name: 'Execution settings' }).closest('aside')!
  expect(rail.compareDocumentPosition(screen.getByRole('button', { name: 'Delete' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
})

it('does not let an existing automation change its kind', () => {
  stubWrites(() => json({}))
  mount({ automation: stored })
  expect(screen.queryByRole('button', { name: 'When GitHub changes' })).toBeNull()
  expect(screen.getByText('On a schedule')).not.toBeNull()
})

it('shows the GitHub fields and how it polls, instead of a preview, for a GitHub automation', () => {
  stubWrites(() => json({}))
  mount({ automation: { ...stored, kind: 'github', schedule: undefined, events: ['issue.opened'], intervalSeconds: 600, filters: { lookbackDays: 7, maxRecords: 25 } } as AutomationDefinition })
  expect(screen.getByRole('button', { name: 'Issue opened' }).getAttribute('aria-pressed')).toBe('true')
  expect(screen.queryByRole('list', { name: 'Next 5 runs' })).toBeNull()
  expect(screen.getByText(/every 10 minutes/)).not.toBeNull()
})

it.each([
  ['AUTOMATIONS_OFF', 'Automations are off on this server.'],
  ['a kind switch', 'change the kind by creating a new automation'],
])('a 409 that is not a revision conflict (%s) shows its own message and no Reload', async (_name, error) => {
  stubWrites(() => json({ error }, 409))
  mount({ automation: stored, onReload: vi.fn() })
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Kept' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain(error)
  expect(alert.textContent).not.toContain('Edited elsewhere')
  expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull()
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Kept')
})

it('deletes an existing automation only after an inline confirm, then leaves the editor', async () => {
  const calls = stubWrites(() => new Response(null, { status: 204 }))
  const onSaved = mount({ automation: stored })
  expect(screen.queryByRole('button', { name: 'Delete automation' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
  expect(screen.getByText('Delete “Digest”? It will stop running and cannot be restored.')).not.toBeNull()
  expect(calls.some((call) => call.method === 'DELETE')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Keep' }))
  expect(screen.getByRole('button', { name: 'Delete' })).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
  fireEvent.click(screen.getByRole('button', { name: 'Delete automation' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalled())
  expect(calls.find((call) => call.method === 'DELETE')?.path).toMatch(/\/automations\/a1$/)
})

it('keeps the editor and says why when the delete fails', async () => {
  stubWrites(() => json({ error: 'not found' }, 404))
  const onSaved = mount({ automation: stored })
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
  fireEvent.click(screen.getByRole('button', { name: 'Delete automation' }))
  expect((await screen.findByRole('alert')).textContent).toContain('not found')
  expect(onSaved).not.toHaveBeenCalled()
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Digest')
})

it('offers no Delete on a new automation', () => {
  stubWrites(() => json({}))
  mount()
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
})

it('keeps Cancel and Save paused in the header action group, the hint in its own status slot', () => {
  stubWrites(() => json({}))
  mount()
  const actions = document.querySelector('[data-slot="page-shell-header-actions"]')!
  const status = actions.querySelector(':scope > [data-slot="page-header-status"]')!
  expect(status.textContent).toBe('Add a name and a prompt to save.')
  expect(actions.querySelector(':scope > [data-slot="page-header-secondary"]')?.textContent).toBe('Cancel')
  expect(actions.querySelector(':scope > [data-slot="page-header-primary"]')?.textContent).toBe('Save paused')
  expect(Array.from(actions.children).map(c => c.getAttribute('data-slot'))).toEqual(['page-header-status', 'page-header-secondary', 'page-header-primary'])
})

it('keeps the page description on desktop and hides it visually below md for screen readers only, so the form starts higher on a phone (hearsay-tools/squawk#4946)', () => {
  stubWrites(() => json({}))
  mount()
  const subtitle = document.querySelector('[data-slot="page-header-subtitle"]')!
  expect(subtitle.textContent).toBe('Define when it runs and the ordinary task it launches.')
  expect(subtitle.className).toContain('max-md:sr-only')
})

it('names missing required fields and reserves the helper line when Save becomes enabled', () => {
  stubWrites(() => json({}))
  mount()
  const save = screen.getByRole('button', { name: 'Save paused' }) as HTMLButtonElement
  const hint = () => document.querySelector('[data-slot="automation-save-hint"]')
  expect(save.disabled).toBe(true)
  expect(hint()?.textContent).toBe('Add a name and a prompt to save.')
  expect(save.getAttribute('aria-describedby')).toBe(hint()?.id)
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Weekly digest' } })
  expect(hint()?.textContent).toBe('Add a prompt to save.')
  fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Summarise the week' } })
  expect(hint()?.textContent).toBe('')
  expect(hint()?.classList.contains('min-h-[1lh]')).toBe(true)
  expect(save.disabled).toBe(false)
  expect(save.hasAttribute('aria-describedby')).toBe(false)
})

it('shows Copy as CLI beside both kinds, following the draft', () => {
  stubWrites(() => json(saved, 201))
  mount()
  fill()
  expect(screen.getByText(new RegExp(`^${productCommand()} automation (add|create) .*Weekly digest`, ""))).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'When GitHub changes' }))
  expect(screen.getByRole('heading', { name: 'Copy as CLI' })).not.toBeNull()
  expect(screen.getByText(new RegExp(`^${productCommand()} automation (add|create) .*Weekly digest`, ""))).not.toBeNull()
})

// hearsay-tools/cezarion#1465: Run once.
describe('one-time schedules', () => {
  const chooseOnce = () => fireEvent.click(screen.getByRole('button', { name: 'Once' }))
  const setWhen = (date: string, hour: string, minute: string) => {
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: date } })
    fireEvent.change(screen.getByLabelText('Hour'), { target: { value: hour } })
    fireEvent.change(screen.getByLabelText('Minute'), { target: { value: minute } })
  }

  it('choosing Once shows date, time, zone and latest start', () => {
    stubWrites(() => json(saved, 201))
    mount()
    chooseOnce()
    expect(screen.getByRole('button', { name: 'Once' }).getAttribute('aria-pressed')).toBe('true')
    for (const label of ['Date', 'Hour', 'Minute', 'Time zone', 'Latest start']) expect(screen.getByLabelText(label)).not.toBeNull()
    expect((screen.getByLabelText('Time zone') as HTMLInputElement).value).toBe('Europe/Warsaw')
    setWhen('2030-01-15', '09', '30')
    expect(screen.getByText(`Runs once at 09:30 on Tue 15 Jan 2030 (Europe/Warsaw). Squawk must be running then.`)).not.toBeNull()
    expect(screen.queryByText(/^Cron:/)).toBeNull()
  })

  it('the summary names the time a DST gap moves the schedule to', () => {
    stubWrites(() => json(saved, 201))
    mount()
    chooseOnce()
    setWhen('2027-03-28', '02', '30')
    expect(screen.getByText(`Runs once at 01:30 on Sun 28 Mar 2027 (Europe/Warsaw). 02:30 does not exist on Sun 28 Mar 2027 in Europe/Warsaw. Squawk must be running then.`)).not.toBeNull()
  })

  it('a past time blocks save and keeps the draft', async () => {
    const calls = stubWrites(() => json(saved, 201))
    const onSaved = mount()
    fill()
    chooseOnce()
    setWhen('2020-01-15', '09', '00')
    expect(screen.getByText('the due time has passed; choose a later time or use Run now')).not.toBeNull()
    expect((screen.getByLabelText('Date') as HTMLInputElement).validationMessage).toBe('the due time has passed; choose a later time or use Run now')
    vi.useFakeTimers({ now: Date.now() })
    fireEvent.click(screen.getByRole('button', { name: 'Save paused' }))
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(calls.filter((call) => call.method === 'POST')).toEqual([])
    expect(onSaved).not.toHaveBeenCalled()
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Weekly digest')
    expect((screen.getByLabelText('Date') as HTMLInputElement).value).toBe('2020-01-15')
  })

  // Review of #1465: a Failed or Missed schedule keeps its past due time. Editing its prompt
  // before Run now or Retry must save; only a changed due time has to be in the future.
  it('an existing schedule past its due time saves a prompt-only edit, but not a new past time', async () => {
    const pastOnce = { ...stored, schedule: { type: 'once', at: '2020-01-15T09:00', timeZone: 'UTC' } } as AutomationDefinition
    const calls = stubWrites(() => json({ automation: pastOnce }))
    const onSaved = mount({ automation: pastOnce })
    expect(screen.queryByText('the due time has passed; choose a later time or use Run now')).toBeNull()
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Go, with more care' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    expect(calls.find((call) => call.method === 'PUT')?.body).toMatchObject({ schedule: { type: 'once', at: '2020-01-15T09:00', timeZone: 'UTC' }, task: { prompt: 'Go, with more care' } })
    setWhen('2020-02-15', '09', '00')
    expect((screen.getByLabelText('Date') as HTMLInputElement).validationMessage).toBe('the due time has passed; choose a later time or use Run now')
  })

  it('a server 400 on time zone renders beside the zone field and keeps the draft', async () => {
    stubWrites(() => json({ error: 'unknown time zone "Etc/Nowhere"; use an IANA name such as Europe/Warsaw' }, 400))
    const onSaved = mount()
    fill()
    chooseOnce()
    setWhen('2030-01-15', '09', '00')
    fireEvent.click(screen.getByRole('button', { name: 'Save paused' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('unknown time zone')
    expect(alert.previousElementSibling?.contains(screen.getByLabelText('Time zone'))).toBe(true)
    expect(onSaved).not.toHaveBeenCalled()
    expect((screen.getByLabelText('Date') as HTMLInputElement).value).toBe('2030-01-15')
  })

  it('an unknown typed zone blocks save with its message', () => {
    stubWrites(() => json(saved, 201))
    mount()
    chooseOnce()
    fireEvent.change(screen.getByLabelText('Time zone'), { target: { value: 'Mars/Base' } })
    expect((screen.getByLabelText('Time zone') as HTMLInputElement).validationMessage).toBe('unknown time zone "Mars/Base"; use an IANA name such as Europe/Warsaw')
  })

  it('keyboard only: Tab reaches every once control in order and Enter saves', async () => {
    const calls = stubWrites(() => json(saved, 201))
    const onSaved = mount()
    fill()
    chooseOnce()
    setWhen('2030-01-15', '09', '00')
    const when = screen.getByRole('group', { name: 'When' })
    const tabbable = [...when.querySelectorAll<HTMLElement>('button, input, select, [role="combobox"], [tabindex]')]
      .filter((element) => element.tabIndex >= 0 && !(element as HTMLButtonElement).disabled)
    const order = ['Date', 'Hour', 'Minute', 'Time zone', 'Latest start'].map((label) => tabbable.indexOf(screen.getByLabelText(label)))
    expect(order.every((index) => index >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    // Enter in a text field submits its form.
    fireEvent.submit(screen.getByLabelText('Date').closest('form')!)
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({ schedule: { type: 'once', at: '2030-01-15T09:00', timeZone: 'Europe/Warsaw' } })
  })
})

it('warns about unsupported placeholders when switching triggers', () => {
  stubWrites(() => json({}))
  mount()
  fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Check {{project}}' } })
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'When GitHub changes' }))
  expect(screen.getByRole('alert').textContent).toContain('{{project}}')
  fireEvent.click(screen.getByRole('button', { name: 'On a schedule' }))
  expect(screen.queryByRole('alert')).toBeNull()
})

it('reports a switch as unsaved until it is back as it was', () => {
  stubWrites(() => json({ automation: stored }))
  mount({ automation: stored })
  const autonomous = screen.getByRole('switch', { name: 'Autonomous' })
  expect(hasUnsentInput()).toBe(false)
  fireEvent.click(autonomous)
  expect(hasUnsentInput()).toBe(true)
  fireEvent.click(autonomous)
  expect(hasUnsentInput()).toBe(false)
})

// hearsay-tools/squawk#4511: the Copy as CLI card names the action the primary button performs.
describe('Copy as CLI names the save action', () => {
  const sentence = () => within(screen.getByRole('region', { name: 'Copy as CLI' })).getByRole('status').textContent

  it('names Save paused on a new automation with the enable switch off', () => {
    stubWrites(() => json(saved, 201))
    mount()
    expect(screen.getByRole('button', { name: 'Save paused' })).not.toBeNull()
    expect(sentence()).toContain('The definition Save paused would create.')
  })

  it('names Save and enable once the enable switch is on', () => {
    stubWrites(() => json(saved, 201))
    mount()
    fireEvent.click(screen.getByRole('switch', { name: 'Enable after saving' }))
    expect(screen.getByRole('button', { name: 'Save and enable' })).not.toBeNull()
    expect(sentence()).toContain('The definition Save and enable would create.')
  })

  it('names Save changes on an existing automation', () => {
    stubWrites(() => json({ automation: stored }))
    mount({ automation: stored })
    expect(screen.getByRole('button', { name: 'Save changes' })).not.toBeNull()
    expect(sentence()).toContain('The definition Save changes would save.')
  })
})
