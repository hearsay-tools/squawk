import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'

import type { GithubItem } from '@open-mercato/cezar-api-client'
import { runStatusPresentation } from '@/lib/status-semantics'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'

import { HandoffHeaderAction, ItemTaskButton } from './handoff-header-action'
import type { GithubRowTask } from './use-github-row-tasks'

const ISSUE: GithubItem = {
  kind: 'issue', number: 5067, title: 'Repair dead links', author: 'ada', createdAt: new Date(Date.UTC(2026, 9, 1)).toISOString(),
  labels: [], body: '', url: 'https://github.com/acme/demo/issues/5067', comments: 0,
}

const TASK: GithubRowTask = {
  runId: 'run-7',
  status: runStatusPresentation({ status: RUN_STATUS.running, archived: false, steps: [] }),
}

afterEach(cleanup)

const draw = (node: React.ReactNode) => render(<MemoryRouter>{node}</MemoryRouter>)

describe('ItemTaskButton', () => {
  it('names the task’s state before Open task and draws its dot', () => {
    draw(<ItemTaskButton runId="run-7" task={TASK} />)
    const link = screen.getByRole('link', { name: `${TASK.status.label} · Open task` })
    expect(link.getAttribute('href')).toBe('/tasks/run-7')
    const dot = link.querySelector('[data-slot="status-dot"]')!
    expect(dot.getAttribute('data-tone')).toBe(TASK.status.tone)
    expect(dot.getAttribute('aria-hidden')).toBe('true')
  })

  it('shortens the label when compact and keeps the state in the accessible name', () => {
    draw(<ItemTaskButton runId="run-7" task={TASK} compact />)
    const link = screen.getByRole('link', { name: `${TASK.status.label} · Open task` })
    expect(link.textContent).toBe('Open task')
    expect(link.getAttribute('title')).toBe(`${TASK.status.label} · Open task`)
  })

  it('reads Open queued task behind a check when only the queued run is known', () => {
    draw(<ItemTaskButton runId="run-8" task={null} />)
    const link = screen.getByRole('link', { name: 'Open queued task' })
    expect(link.getAttribute('href')).toBe('/tasks/run-8')
    expect(link.querySelector('[data-slot="status-dot"]')).toBeNull()
  })

  it('reads Open task, with no state to name, when compact and only the queued run is known', () => {
    draw(<ItemTaskButton runId="run-8" task={null} compact />)
    expect(screen.getByRole('link', { name: 'Open queued task' }).textContent).toBe('Open task')
  })
})

describe('HandoffHeaderAction', () => {
  it('offers Hand to agent while no run is known', () => {
    draw(<HandoffHeaderAction item={ISSUE} task={null} queuedRunId={null} />)
    expect(screen.getByRole('button', { name: 'Hand to agent' }).getAttribute('data-action')).toBe('gh-header-handoff')
  })

  it('links the task that names the item, in preference to a run queued from this page', () => {
    draw(<HandoffHeaderAction item={ISSUE} task={TASK} queuedRunId="run-8" />)
    const link = screen.getByRole('link', { name: /Open task/ })
    expect(link.getAttribute('href')).toBe('/tasks/run-7')
    expect(link.getAttribute('data-action')).toBe('gh-header-view-task')
    expect(screen.queryByRole('button', { name: 'Hand to agent' })).toBeNull()
  })

  it('links the queued run when no task names the item yet', () => {
    draw(<HandoffHeaderAction item={ISSUE} task={null} queuedRunId="run-8" />)
    expect(screen.getByRole('link', { name: 'Open queued task' }).getAttribute('href')).toBe('/tasks/run-8')
  })
})
