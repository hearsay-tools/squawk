// real-clock: fixed card timestamps only; no assertions about displayed relative age.
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiRun, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import { cardOpenPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { RUN_STATUS, makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { createQueryClient } from '@/api/query-client'
import { resetCardDockMemoryForTests } from '@/lib/card-dock-state'
import { NeedsYouPaneContext, NeedsYouPaneSlot } from '@/routes/task-thread/needs-you-pane'
import { SupervisorCardStack } from './supervisor-card-stack'

const open = cardOpenPhaseSchema.enum.open
const ts = '2026-12-10T10:00:00.000Z'

function makeCard(id: string, overrides: Partial<SupervisorCard> = {}): SupervisorCard {
  return {
    id,
    kind: 'question',
    authority: 'supervisor',
    blocking: true,
    notify: 'while-open',
    phase: open,
    title: 'File issues',
    context: 'Review findings before opening the PR.',
    payload: {
      questions: [{ header: 'File issues', question: 'Which issues should I draft?', options: [{ label: 'Only 1' }, { label: 'Both' }] }],
    },
    createdAt: ts,
    updatedAt: ts,
    createdByRunId: 'run-1',
    ...overrides,
  }
}

function makeRun(cards: SupervisorCard[], cardUis: Record<string, CardUiDescriptor> = {}): ApiRun {
  return {
    ...makeRunRecord({ id: 'run-1', status: RUN_STATUS.waiting, cards }),
    cardUis,
  }
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
})

afterEach(() => {
  cleanup()
  resetCardDockMemoryForTests()
  vi.unstubAllGlobals()
})

function renderNeedsYouTab(run: ApiRun) {
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter>
        <SupervisorCardStack
          run={run}
          host={{ needsYou: { key: 'k1', cardId: null, clear: vi.fn() } }}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function SidePaneHarness({ run }: { run: ApiRun }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  return (
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter>
        <NeedsYouPaneContext.Provider value={slot}>
          <div data-slot="thread-dock">
            <SupervisorCardStack
              run={run}
              host={{
                needsYou: { key: 'k1', cardId: null, clear: vi.fn() },
                besideNeedsYou: true,
                onFocusNeedsYou: vi.fn(),
              }}
            />
          </div>
          <NeedsYouPaneSlot register={setSlot} />
        </NeedsYouPaneContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>
  )
}

describe('Task Needs you tab unified card selector', () => {
  it('hides the selector strip and heading for a single card and shows its full ActionHeader', () => {
    const q1 = makeCard('00000000-0000-4000-8000-000000000001')
    const run = makeRun([q1], {
      [q1.id]: { view: { id: 'question' }, tabLabel: 'Question', submitLabel: 'Answer', fields: [] },
    })
    const { container } = renderNeedsYouTab(run)
    expect(container.querySelector('[data-slot="card-dock-strip"]')).toBeNull()
    expect(container.querySelector('[data-slot="card-dock-heading"]')).toBeNull()
    const header = container.querySelector('[data-slot="action-header"]')!
    expect(within(header as HTMLElement).getByRole('heading', { name: 'File issues' })).toBeTruthy()
    expect(header.querySelector('[data-slot="action-header-kind"]')?.textContent).toBe('Question')
    expect(within(header as HTMLElement).queryByText('Required')).toBeNull()
    expect(header.closest('[data-slot="decision-frame"]')?.className).toContain('border-pending')
    expect(header.textContent).not.toContain('1 of 1')
  })

  it('renders a title-first horizontal card selector for 2+ cards, supports keyboard nav, and names the selected card in the frame', () => {
    const q1 = makeCard('00000000-0000-4000-8000-000000000001', { title: 'File issues', blocking: true })
    const q2 = makeCard('00000000-0000-4000-8000-000000000002', { title: 'Choose a release branch', blocking: true })
    const merge = makeCard('00000000-0000-4000-8000-000000000003', {
      kind: 'merge_pr',
      authority: 'operator',
      blocking: false,
      title: 'Merge the release fix',
      pr: { owner: 'hearsay-tools', repo: 'squawk', number: 42 },
      payload: { prNumber: 42 },
    })
    const run = makeRun([q1, q2, merge], {
      [q1.id]: { view: { id: 'question' }, tabLabel: 'Question', submitLabel: 'Answer', fields: [] },
      [q2.id]: { view: { id: 'question' }, tabLabel: 'Question', submitLabel: 'Answer', fields: [] },
      [merge.id]: { fields: [], submitLabel: 'Merge', tabLabel: 'Merge PR' },
    })

    const { container } = renderNeedsYouTab(run)
    expect(container.querySelector('[data-slot="card-dock-heading"]')).toBeNull()
    const tablist = screen.getByRole('tablist', { name: 'Needs you' })
    const tabs = within(tablist).getAllByRole('tab')
    expect(tabs).toHaveLength(3)
    expect(tabs.map((tab) => tab.querySelector('[data-slot="selector-card-title"]')?.textContent)).toEqual([
      'File issues',
      'Choose a release branch',
      'Merge the release fix',
    ])
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true')
    expect(tabs[0]!.getAttribute('data-active')).toBe('true')
    expect(tabs[0]!.className).toContain('border-accent-strong')
    expect(tabs[0]!.textContent).toContain('Question')
    expect(tabs[0]!.textContent).not.toContain('Required')
    expect(tabs[0]!.dataset.blocking).toBe('true')
    expect(tabs[2]!.textContent).toContain('Merge PR')
    expect(tabs[2]!.textContent).not.toContain('Required')
    expect(container.querySelector('[data-slot="card-dock-barrier"]')?.textContent).toContain('2 required')

    // The selection and frame agree
    const view = container.querySelector('[data-slot="action-view"]')!
    expect(within(view as HTMLElement).getByRole('heading', { name: 'File issues' })).toBeTruthy()
    expect(view.textContent).toContain('1 of 3')

    // Clicking the already-selected card keeps the panel open
    fireEvent.click(tabs[0]!)
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true')
    expect(container.querySelector('[data-slot="action-view"]')).not.toBeNull()

    // Keyboard navigation moves focus across tabs
    tabs[0]!.focus()
    fireEvent.keyDown(tabs[0]!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(tabs[1])
    fireEvent.keyDown(tabs[1]!, { key: 'End' })
    expect(document.activeElement).toBe(tabs[2])
    fireEvent.keyDown(tabs[2]!, { key: 'Home' })
    expect(document.activeElement).toBe(tabs[0])

    // Selecting the merge card updates the frame while preserving its PR chip
    fireEvent.click(tabs[2]!)
    expect(tabs[2]!.getAttribute('aria-selected')).toBe('true')
    expect(within(view as HTMLElement).getByRole('heading', { name: 'Merge the release fix' })).toBeTruthy()
    expect(view.textContent).toContain('3 of 3')
    expect(view.textContent).toContain('Optional')
    expect(view.querySelector('[data-slot="pr-chip"]')?.textContent).toContain('#42')
  })

  it('keeps the Session composer dock compact while showing the card selector in the Needs you side pane for 2+ cards', () => {
    const q1 = makeCard('00000000-0000-4000-8000-000000000001', { title: 'File issues', blocking: true })
    const manual = makeCard('00000000-0000-4000-8000-000000000004', {
      kind: 'manual',
      blocking: false,
      title: 'Review follow-up tasks',
      payload: {},
    })
    const run = makeRun([q1, manual], {
      [q1.id]: { view: { id: 'question' }, tabLabel: 'Question', submitLabel: 'Answer', fields: [] },
      [manual.id]: { view: { id: 'checklist' }, fields: [], submitLabel: 'Done' },
    })

    const { container } = render(<SidePaneHarness run={run} />)
    const dock = container.querySelector('[data-slot="thread-dock"]')!
    const pane = container.querySelector('[data-slot="needs-you-pane"]')!

    // Session composer dock stays compact with Needs you · 2 heading
    expect(dock.querySelector('[data-slot="card-dock-heading"]')?.textContent).toContain('Needs you · 2')

    // Side pane shows the title-first selector (with no redundant Needs you · N heading)
    expect(pane.querySelector('[data-slot="card-dock-heading"]')).toBeNull()
    const selector = pane.querySelector('[data-slot="needs-you-selector"]')!
    expect(selector).not.toBeNull()
    const paneTabs = within(selector as HTMLElement).getAllByRole('tab')
    expect(paneTabs.map((tab) => tab.querySelector('[data-slot="selector-card-title"]')?.textContent)).toEqual([
      'File issues',
      'Review follow-up tasks',
    ])
    expect(paneTabs[1]!.textContent).toContain('To do')
  })
})
