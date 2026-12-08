import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useParams } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { ProjectScopeProvider } from '@/api/project-scope-context'
import { jsonResponse } from '@/test/fetch-routes'
import { openOptions, optionValues, selectedValue } from '@/test/option-select.testkit'

import { ACTIVITY_WAIT_KIND, RUN_STATUS, iso, project, request, run, snapshot, worker } from './activity.testkit'
import { GlobalActivityRoute } from './global-activity-route'
import { ProjectActivityRoute } from './activity-route'

const fetchMock = vi.fn<typeof fetch>()

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const A1 = run({ runId: 'a1', title: 'Porting upstream SSE' })
const A2 = run({ runId: 'a2', title: 'Fixing flaky shard', status: RUN_STATUS.waiting, rung: 'needs-you', wait: { kind: ACTIVITY_WAIT_KIND.human, since: iso(-60_000), detail: { reason: 'question', question: 'Retry the shard?' } } })
const G1 = run({ runId: 'g1', title: 'Adding verdict schema', workers: [worker({ runId: 'g1-w1' }), worker({ runId: 'g1-w2' }), worker({ runId: 'g1-w3', status: RUN_STATUS.done, rung: 'done' })] })
const ALPHA_PEER = request({ senderRunId: 'a1', recipientRunId: 'a2' })
// A request whose other end is in another project.
const GAMMA_AWAY = request({ senderRunId: 'g1', recipientRunId: 'a1', recipientTitle: 'Porting upstream SSE' })

const SNAPSHOT = snapshot(
  project({ projectId: 'alpha', name: 'alpha', inReview: 1, tasks: [A1, A2], requests: [ALPHA_PEER] }),
  project({ projectId: 'beta', name: 'beta', loaded: false }),
  project({ projectId: 'gamma', name: 'gamma', tasks: [G1], requests: [GAMMA_AWAY] }),
  project({ projectId: 'delta', name: 'delta', inReview: 2 }),
  project({ projectId: 'eps', name: 'eps', unavailable: { status: 503, error: 'The run store is locked by another process.' } }),
  project({ projectId: 'zeta', name: 'zeta' }),
)

const registryEntry = (id: string) => ({ id, name: id, root: `/home/me/${id}`, addedAt: iso(-86_400_000), lastOpenedAt: iso(-60_000), source: 'local', status: 'ok' })

function serve({ body = SNAPSHOT, status = 200, order = ['gamma', 'alpha'] }: { body?: unknown; status?: number; order?: string[] } = {}) {
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(String(input), 'http://cockpit.test')
    const path = url.pathname
    if (path === '/api/v1/workspace/activity') {
      const id = url.searchParams.get('project')
      return jsonResponse(id ? snapshot(...SNAPSHOT.projects.filter((project) => project.projectId === id)) : body, status)
    }
    if (path === '/api/v1/projects') return jsonResponse({ projects: ['alpha', 'beta', 'gamma', 'delta', 'eps'].map(registryEntry), bootProject: 'alpha', projectsDir: '~/projects' })
    if (path === '/api/v1/workspace/ui-state') return jsonResponse({ sidebar: { projectOrder: order } })
    return jsonResponse({ error: 'not found' }, 404)
  })
}

function ScopedActivity() {
  const { projectId = '' } = useParams()
  return <ProjectScopeProvider projectId={projectId}><ProjectActivityRoute /></ProjectScopeProvider>
}

function renderRoute(pathname = '/activity', state?: unknown) {
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter initialEntries={[{ pathname, state }]}>
        <Routes>
          <Route path="/activity" element={<GlobalActivityRoute />} />
          <Route path="/p/:projectId/activity" element={<ScopedActivity />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

/** The scope Select's accessible name. */
const SCOPE = 'Activity scope'
function header(): HTMLElement {
  const el = document.querySelector<HTMLElement>('[data-slot="page-shell-header"]')
  if (!el) throw new Error('Missing page-shell-header')
  return el
}
const scopeTrigger = () => within(header()).getByRole('combobox', { name: SCOPE })
const panelIds = () => Array.from(document.querySelectorAll('[data-slot="activity-panel"]')).map((panel) => panel.getAttribute('data-project'))
const panel = (id: string) => document.querySelector(`[data-slot="activity-panel"][data-project="${id}"]`) as HTMLElement
const row = (runId: string) => document.querySelector(`[data-activity-row="${runId}"]`) as HTMLElement
const chip = (label: string) => document.querySelector(`[data-chip="${label}"]`)?.textContent
const lineText = (el: HTMLElement) => Array.from(el.querySelectorAll('[data-slot="activity-line-text"] li')).map((li) => li.textContent)

/** Wait until the scope Select offers `expected`, then commit the option named `nextLabel`. */
async function chooseScopeWithOptions(expected: string[], nextLabel: string) {
  const listbox = await waitFor(async () => {
    if (!document.querySelector('[role="listbox"]')) await openOptions(scopeTrigger())
    const el = document.querySelector<HTMLElement>('[role="listbox"]')
    if (!el) throw new Error('Select listbox did not open')
    const items = within(el).getAllByRole('option')
    if (items.length !== expected.length) {
      fireEvent.keyDown(items[0]!, { key: 'Escape' })
      throw new Error(`Expected ${expected.length} scope options, got ${items.length}`)
    }
    return el
  })
  expect(within(listbox).getAllByRole('option').map((option) => option.getAttribute('data-value') ?? '')).toEqual(expected)
  fireEvent.keyDown(within(listbox).getByRole('option', { name: nextLabel }), { key: 'Enter' })
}

async function expectScopeHeading(scopeName: string) {
  await waitFor(() => {
    expect(within(header()).getByRole('heading', { level: 1, name: `Activity · ${scopeName}` })).toBeTruthy()
  })
}

describe('GlobalActivityRoute', () => {
  // Rule: hearsay-tools/squawk#4585 — one scope Select, the same list on the project view and the global one.
  it.each(['alpha', 'beta', 'gamma', 'delta', 'eps'])(
    'offers All projects and every registered project in one Select on both views, and navigates to %s and back',
    async (id) => {
      serve()
      renderRoute()
      await screen.findByRole('heading', { level: 3, name: 'Adding verdict schema' })
      const everyScope = ['', 'alpha', 'beta', 'gamma', 'delta', 'eps']
      expect(selectedValue(scopeTrigger())).toBe('')
      await chooseScopeWithOptions(everyScope, id)
      await expectScopeHeading(id)
      expect(selectedValue(scopeTrigger())).toBe(id)
      await chooseScopeWithOptions(everyScope, 'All projects')
      await expectScopeHeading('All projects')
      expect(selectedValue(scopeTrigger())).toBe('')
    },
  )

  it('keeps summary counters read-only and visually distinct from review navigation', async () => {
    serve()
    renderRoute()
    await screen.findByRole('heading', { level: 3, name: 'Porting upstream SSE' })
    const summary = screen.getByRole('group', { name: 'Summary' })
    expect(summary.getAttribute('aria-live')).toBe('polite')
    expect(within(summary).getAllByRole('link')).toHaveLength(1)
    for (const label of ['Needs you', 'Waiting outside', 'Agents working', 'Open requests']) {
      const counter = summary.querySelector(`[data-chip="${label}"]`)!
      expect(counter.tagName).toBe('LI')
      expect(counter.getAttribute('tabindex')).toBeNull()
      expect(counter.className).not.toMatch(/rounded-full|shadow-card|border-card-edge|bg-card/)
      expect(counter.querySelector('a, button, [role="button"]')).toBeNull()
    }
    expect(within(summary).getByRole('link', { name: /need review/ }).getAttribute('href')).toBe('/tasks')
  })

  it('shows unloaded and unavailable notice panels in rail order and groups active tasks when toggled', async () => {
    serve()
    renderRoute()
    await waitFor(() => expect(panelIds()).toEqual(['beta', 'eps']))
    // Flat priority order by default; clicking Group by project groups Working rows in project-rail order.
    const toggle = screen.getByRole('button', { name: 'Group by project' })
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    const workingGroups = Array.from(document.querySelectorAll('[data-slot="activity-working"] [data-slot="activity-project-group"]'))
      .map((el) => el.getAttribute('data-project'))
    expect(workingGroups).toEqual(['gamma', 'alpha'])
  })

  it('puts the projects the counts leave out directly under the summary, and says so in it', async () => {
    serve()
    renderRoute()
    await waitFor(() => expect(panelIds()).toEqual(['beta', 'eps']))
    const summary = document.querySelector('[data-slot="activity-summary"]') as HTMLElement
    expect(summary.nextElementSibling?.getAttribute('data-slot')).toBe('activity-panels')
    expect(within(summary).getByText('1 project not loaded · 1 project could not be read — not counted').getAttribute('data-slot')).toBe('activity-summary-scope')
  })

  it('adds no scope caveat when every project is read', async () => {
    serve({ body: snapshot(...SNAPSHOT.projects.filter((project) => project.loaded && !project.unavailable)) })
    renderRoute()
    await screen.findByRole('heading', { level: 3, name: 'Porting upstream SSE' })
    expect(document.querySelector('[data-slot="activity-summary-scope"]')).toBeNull()
    expect(document.querySelector('[data-slot="activity-panels"]')).toBeNull()
  })

  it('collapses loaded idle projects into one line, and never an unloaded or unavailable one', async () => {
    serve()
    renderRoute()
    const idle = await screen.findByText(/more projects have no active work/)
    expect(idle.textContent).toBe('2 more projects have no active work: delta, zeta')
    expect(within(idle).getByRole('link', { name: 'delta' }).getAttribute('href')).toBe('/p/delta/activity')
    expect(within(idle).queryByRole('link', { name: 'beta' })).toBeNull()
    expect(within(idle).queryByRole('link', { name: 'eps' })).toBeNull()
    expect(panel('beta').textContent).toContain('Not loaded in this cockpit')
    expect(within(panel('beta')).getByRole('link', { name: 'Open project →' }).getAttribute('href')).toBe('/p/beta/')
    expect(panel('eps').textContent).toContain('The run store is locked by another process.')
  })

  it('counts every project in the summary band', async () => {
    serve()
    renderRoute()
    await screen.findByRole('heading', { level: 3, name: 'Porting upstream SSE' })
    expect(chip('Needs you')).toBe('1Needs you1 task waits behind')
    expect(chip('Waiting outside')).toBe('0Waiting outside')
    // Two running tasks and two live workers, in one card each.
    expect(chip('Agents working')).toBe('4Agents workingon 2 lines of work')
    expect(chip('Open requests')).toBe('2 open requests')
    // Every Open requests row carries its project's pill, as the rows above it do (hearsay-tools/squawk#5143).
    const requestPills = Array.from(document.querySelectorAll('[data-slot="activity-request"]'), (entry) => entry.querySelector('[data-slot="activity-project-badge"]')?.textContent)
    expect(requestPills.sort()).toEqual(['alpha', 'gamma'])
    expect(chip('Needs review')).toBe('3 need review')
    expect(screen.getByRole('link', { name: /3 need review/ }).getAttribute('href')).toBe('/tasks')
    expect(selectedValue(SCOPE)).toBe('')
  })

  it('leads with Attention decisions carrying project identity, then the agents at work with their worker tiles', async () => {
    serve()
    renderRoute()
    await screen.findByRole('heading', { level: 3, name: 'Adding verdict schema' })
    expect(row('a2').getAttribute('data-slot')).toBe('activity-decision')
    expect(row('a2').querySelector('[data-slot="activity-project-badge"]')?.textContent).toBe('alpha')
    // The decision card names its wait, apart from task age (hearsay-tools/squawk#5143).
    expect(row('a2').querySelector('[data-slot="activity-age"]')?.textContent).toMatch(/^waiting \d/)
    expect(row('a2').querySelector('[data-slot="activity-main"]')?.textContent).toBe('Retry the shard?')
    expect(within(row('a2')).getByRole('button', { name: 'Answer' })).toBeTruthy()
    expect(row('a1').querySelector('[data-slot="activity-heartbeat"]')).not.toBeNull()
    expect(row('g1').querySelectorAll('[data-slot="activity-worker"]')).toHaveLength(2)
  })

  // Rule: hearsay-tools/squawk#4585 — on a phone a long title shows two lines and an ellipsis, inside a 44 px link.
  it('clamps decision and working row titles to two lines on a phone', async () => {
    serve()
    renderRoute()
    await screen.findByRole('heading', { level: 3, name: 'Adding verdict schema' })
    for (const runId of ['a2', 'g1']) {
      const link = within(row(runId)).getByRole('heading', { level: 3 }).querySelector('a')!
      expect(link.className).toContain('max-md:min-h-tap')
      expect(link.className).toContain('max-md:min-w-tap')
      expect(link.querySelector('span')?.className).toContain('max-md:line-clamp-2')
    }
  })

  it('links each row to its task with the text form of its peer requests', async () => {
    serve()
    renderRoute()
    await screen.findByRole('heading', { level: 3, name: 'Porting upstream SSE' })
    expect(within(row('a1')).getByRole('link', { name: 'Porting upstream SSE' }).getAttribute('href')).toBe('/p/alpha/tasks/a1')
    expect(within(row('g1')).getByRole('link', { name: 'Adding verdict schema' }).getAttribute('href')).toBe('/p/gamma/tasks/g1')
    expect(lineText(row('a1'))).toEqual(['Waiting for a reply from Fixing flaky shard'])
    expect(lineText(row('a2'))).toEqual(['Porting upstream SSE waits for your reply'])
    expect(lineText(row('g1'))).toEqual(['Waiting for a reply from Porting upstream SSE'])
    // The sender names the task that owes it a reply.
    expect(within(row('a1')).getByRole('link', { name: '→ Fixing flaky shard' }).getAttribute('href')).toBe('/p/alpha/tasks/a2')
  })

  it('keeps the header and the scope switch while the snapshot loads', async () => {
    serve()
    // The snapshot never answers; the registry still does.
    const answer = fetchMock.getMockImplementation()
    fetchMock.mockImplementation(async (input, init) => (String(input).startsWith('/api/v1/workspace/activity') ? new Promise<Response>(() => {}) : answer!(input, init)))
    renderRoute()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('Activity')
    expect(screen.getByRole('status').textContent).toBe('Loading activity…')
    await waitFor(async () => expect(await optionValues(SCOPE)).toContain('alpha'))
  })

  // Rule: hearsay-tools/squawk#4585 — an unread project's zero counts are unknown, never "Nothing active".
  it.each([
    ['every project was read', [project({ projectId: 'alpha', name: 'alpha' })], 'Nothing active'],
    ['one project could not be read', [project({ projectId: 'alpha', name: 'alpha' }), project({ projectId: 'beta', name: 'beta', loaded: false })], 'Nothing active in the projects that could be read'],
    ['no project could be read', [project({ projectId: 'beta', name: 'beta', loaded: false })], 'No activity could be read'],
  ])('with zero counts, says so when %s', async (_name, projects, text) => {
    serve({ body: snapshot(...projects) })
    renderRoute()
    await waitFor(() => expect(screen.getByRole('group', { name: 'Summary' }).textContent).toBe(text))
  })

  it('says when there is no project to show', async () => {
    serve({ body: snapshot() })
    renderRoute()
    expect(await screen.findByText('No projects to show.')).toBeTruthy()
  })

  it('says so when the snapshot cannot be read, with a retry', async () => {
    serve({ status: 404, body: { error: 'project not found' } })
    renderRoute()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Could not load activity')
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeTruthy()
  })
})
