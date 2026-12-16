// real-clock: fixed card timestamps, no assertions about age.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { cardOpenPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { makeHostRunSummary } from '@/test/multi-host.testkit'
import { NeedsYouPage, WorkspaceNeedsYouRoute } from './page'

const quickActionCalls = vi.hoisted(() => vi.fn())
vi.mock('@/lib/capabilities', () => ({ useActivityAvailability: () => 'available' }))
vi.mock('./session', () => ({ PeekSession: () => null, PermissionDecisionRow: () => null }))
vi.mock('./state-decision', () => ({ StateDecision: ({ projectId, onResolved }: { projectId: string; onResolved: () => void }) => (
  <button onClick={onResolved}>Resolve {projectId}</button>
) }))
vi.mock('./card-decision', () => ({
  CardDecision: () => null,
  CardQuickAction: (props: { cardId?: string }) => {
    quickActionCalls(props.cardId)
    return <button type="button">Quick {props.cardId}</button>
  },
}))
afterEach(() => { cleanup(); quickActionCalls.mockReset() })

const review = makeHostRunSummary('same', { status: RUN_STATUS.review })
const failure = makeHostRunSummary('broken', { status: RUN_STATUS.failed })
const projects = [
  { id: 'one', name: 'First', runs: [review, failure] },
  { id: 'two', name: 'Second', runs: [review] },
]
function Search() {
  return <output>{useLocation().search}</output>
}

it('separates matching IDs by project and advances within the URL filter', () => {
  render(<MemoryRouter initialEntries={['/needs-you?kind=review']}>
    <NeedsYouPage projects={projects} workspace refresh={() => undefined} />
  </MemoryRouter>)
  expect(screen.queryByText('broken')).toBeNull()
  fireEvent.click(screen.getByText('Resolve one'))
  expect(screen.getByText('Resolve two')).toBeTruthy()
})

it('removes an unknown filter without discarding other parameters', async () => {
  render(<MemoryRouter initialEntries={['/needs-you?kind=bogus&keep=1']}>
    <Search />
    <NeedsYouPage projects={projects} workspace refresh={() => undefined} />
  </MemoryRouter>)
  expect(await screen.findByText('?keep=1')).toBeTruthy()
  expect(screen.getByText('broken')).toBeTruthy()
})

it('shows missing project names instead of a false empty state', () => {
  render(<MemoryRouter><NeedsYouPage projects={[]} workspace unread={['Alpha']} refresh={() => undefined} /></MemoryRouter>)
  expect(screen.getByRole('alert').textContent).toContain('Could not read 1 projects')
  expect(screen.getByRole('alert').textContent).toContain('Alpha')
  expect(screen.queryByText('Clear skies')).toBeNull()
})

it('links the complete empty workspace to workspace Activity', () => {
  render(<MemoryRouter initialEntries={['/needs-you']}>
    <NeedsYouPage projects={[]} workspace refresh={() => undefined} />
  </MemoryRouter>)
  expect(screen.getByText('Clear skies')).toBeTruthy()
  expect(screen.getByRole('link', { name: "See what's in flight" }).getAttribute('href')).toBe('/activity')
})

const queries = vi.hoisted(() => ({ useProjects: vi.fn(), useRunsIndex: vi.fn() }))
vi.mock('@/api/queries', () => queries)

it('moves from a failed workspace read to partial decisions and retries both sources', () => {
  const registry = vi.fn()
  const index = vi.fn()
  queries.useProjects.mockReturnValue({ data: { projects }, refetch: registry })
  queries.useRunsIndex.mockReturnValueOnce({}).mockReturnValueOnce({ isError: true, refetch: index })
    .mockReturnValue({ data: { runs: [{ ...review, projectId: 'one' }, { ...failure, projectId: 'one' },
      { ...review, projectId: 'new' }], unread: ['two'] }, refetch: index })
  const route = () => <MemoryRouter><WorkspaceNeedsYouRoute /></MemoryRouter>
  const view = render(route())
  expect(screen.getByText('Loading decisions…')).toBeTruthy()
  view.rerender(route())
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(registry).toHaveBeenCalledOnce()
  expect(index).toHaveBeenCalledOnce()
  view.rerender(route())
  expect(screen.getByRole('alert').textContent).toContain('Second')
  expect(screen.getByText('Resolve one')).toBeTruthy()
  expect(screen.getByText('broken')).toBeTruthy()
  expect(screen.getByText('new')).toBeTruthy()
})

it('renders summary counts, multi-card task pill, question preview headline, non-question preview, and mounts quick actions only for manual/merge_pr', () => {
  const open = cardOpenPhaseSchema.enum.open
  const qCard = {
    id: '00000000-0000-4000-8000-000000000011',
    kind: 'question',
    authority: 'supervisor' as const,
    blocking: true,
    notify: 'while-open' as const,
    phase: open,
    createdAt: '2026-12-10T10:00:00.000Z',
    title: 'Approval',
    preview: 'Deploy the mobile redesign to staging? (+1 more)',
  }
  const startA = {
    id: '00000000-0000-4000-8000-000000000012',
    kind: 'start_task',
    authority: 'supervisor' as const,
    blocking: false,
    notify: 'while-open' as const,
    phase: open,
    createdAt: '2026-12-10T10:01:00.000Z',
    title: 'Follow-up docs',
    preview: 'Update the mobile cockpit guide with screenshots.',
  }
  const manualCard = {
    id: '00000000-0000-4000-8000-000000000013',
    kind: 'manual',
    authority: 'supervisor' as const,
    blocking: false,
    notify: 'while-open' as const,
    phase: open,
    createdAt: '2026-12-10T10:02:00.000Z',
    title: 'Verify telemetry',
    preview: 'Check Grafana error rate after rollout.',
  }
  const runs = [
    makeHostRunSummary('q-task', { title: 'Roll out mobile UI', status: RUN_STATUS.waiting, openCards: [qCard] }),
    makeHostRunSummary('multi-task', { title: 'Post-release checklist', status: RUN_STATUS.running, openCards: [startA, manualCard] }),
  ]
  render(
    <MemoryRouter initialEntries={['/p/one/needs-you']}>
      <NeedsYouPage projects={[{ id: 'one', name: 'First', runs }]} refresh={() => undefined} />
    </MemoryRouter>,
  )

  // Summary beside heading
  expect(document.querySelector('[data-slot="needs-you-summary"]')?.textContent).toBe('3 cards · 2 tasks')

  // Task headers: 1-card task has no count pill; 2-card task has count pill "2"
  const groups = document.querySelectorAll('[data-slot="needs-you-group"]')
  expect(groups).toHaveLength(2)
  expect(groups[0]!.querySelector('[data-group-count]')).toBeNull()
  expect(groups[1]!.querySelector('[data-group-count]')?.textContent).toBe('2')
  expect(within(groups[0] as HTMLElement).getByRole('link', { name: 'Open task' })).toBeTruthy()

  // Question card shows preview as headline first, quiet metadata below (no stacked pills above title)
  const questionRow = document.querySelector('[data-slot="needs-you-row"][data-kind="question"]') as HTMLElement
  expect(questionRow.getAttribute('data-required')).toBe('true')
  expect(questionRow.querySelector('[data-slot="pill"]')).toBeNull()
  expect(questionRow.querySelector('[data-slot="needs-you-required"]')?.textContent).toContain('Required')
  expect(questionRow.querySelector('[data-slot="needs-you-question-tag"]')?.textContent).toBe('Approval')
  const headline = questionRow.querySelector('[data-slot="needs-you-headline"]')!
  const required = questionRow.querySelector('[data-slot="needs-you-required"]')!
  expect(headline.textContent).toBe('Deploy the mobile redesign to staging? (+1 more)')
  expect(headline.compareDocumentPosition(required) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(questionRow.querySelector('[data-slot="needs-you-preview"]')).toBeNull()

  // The first row opens on desktop with the teal active frame
  expect(questionRow.getAttribute('data-active')).toBe('true')
  expect(questionRow.firstElementChild?.className).toContain('border-accent-strong')

  // Non-question card shows title as headline and 1-line preview below when collapsed
  const startRow = document.querySelector('[data-slot="needs-you-row"][data-kind="start_task"]') as HTMLElement
  expect(startRow.getAttribute('data-required')).toBeNull()
  expect(startRow.querySelector('[data-slot="needs-you-required"]')).toBeNull()
  expect(startRow.querySelector('[data-slot="needs-you-headline"]')?.textContent).toBe('Follow-up docs')
  expect(startRow.querySelector('[data-slot="needs-you-preview"]')?.textContent).toBe('Update the mobile cockpit guide with screenshots.')

  // No redundant Open button; CardQuickAction only mounts for manual/merge_pr (not question or start_task)
  expect(screen.queryByRole('button', { name: 'Open' })).toBeNull()
  expect(quickActionCalls).toHaveBeenCalledTimes(1)
  expect(quickActionCalls).toHaveBeenCalledWith(manualCard.id)

  // Clicking a collapsed row switches the teal active highlight to it
  fireEvent.click(within(startRow).getByRole('button', { expanded: false }))
  expect(startRow.getAttribute('data-active')).toBe('true')
  expect(startRow.firstElementChild?.className).toContain('border-accent-strong')
  expect(startRow.querySelector('[data-slot="needs-you-preview"]')).toBeNull()
})

it('uses singular summary wording for 1 card and 1 task', () => {
  render(
    <MemoryRouter initialEntries={['/p/one/needs-you']}>
      <NeedsYouPage projects={[{ id: 'one', name: 'First', runs: [review] }]} refresh={() => undefined} />
    </MemoryRouter>,
  )
  expect(document.querySelector('[data-slot="needs-you-summary"]')?.textContent).toBe('1 card · 1 task')
})
