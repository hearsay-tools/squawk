import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { makeHostRunSummary } from '@/test/multi-host.testkit'
import { NeedsYouPage } from './page'

vi.mock('@/lib/capabilities', () => ({ useActivityAvailability: () => 'available' }))
vi.mock('./session', () => ({ PeekSession: () => null, PermissionDecisionRow: () => null }))
vi.mock('./state-decision', () => ({ StateDecision: ({ projectId, onResolved }: { projectId: string; onResolved: () => void }) => (
  <button onClick={onResolved}>Resolve {projectId}</button>
) }))
vi.mock('./card-decision', () => ({ CardDecision: () => null, CardQuickAction: () => null }))
afterEach(cleanup)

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
