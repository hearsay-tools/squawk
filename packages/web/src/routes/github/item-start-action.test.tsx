import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { GithubItem } from '@open-mercato/cezar-api-client'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { isNewTaskPanelCovered } from '@/lib/new-task-panel'
import { runStatusPresentation, type StatusPresentation } from '@/lib/status-semantics'

import { ItemStartAction } from './item-start-action'
import type { GithubRowTask, ItemTaskState } from './use-github-row-tasks'

const open = vi.hoisted(() => vi.fn())
vi.mock(import('@/lib/new-task-panel'), async (original) => ({
  ...await original(),
  isNewTaskPanelCovered: vi.fn(),
  useNewTaskPanelNavigation: () => ({ open }) as never,
}))

const ISSUE: GithubItem = {
  kind: 'issue', number: 5067, title: 'Repair dead links', author: 'ada', createdAt: new Date(Date.UTC(2026, 9, 1)).toISOString(),
  labels: [], body: 'A long text', url: 'https://github.com/acme/demo/issues/5067', comments: 0,
}
const STATUS: StatusPresentation = runStatusPresentation({ status: RUN_STATUS.running, archived: false })
const LIVE: GithubRowTask = { runId: 'run-7', status: STATUS, finished: false }
const DONE: GithubRowTask = { runId: 'run-7', status: runStatusPresentation({ status: RUN_STATUS.done, archived: false }), finished: true }
const QUEUED: GithubRowTask = { runId: 'run-8', status: null, finished: false }

beforeEach(() => { vi.mocked(isNewTaskPanelCovered).mockReturnValue(false) })
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const draw = (task: ItemTaskState, props: { compact?: boolean; place?: 'header' | 'row' } = {}) =>
  render(<MemoryRouter><ItemStartAction item={ISSUE} task={task} {...props} /></MemoryRouter>)
const startButton = () => screen.queryByRole<HTMLButtonElement>('button', { name: 'Start task' })

describe('the task of an item', () => {
  it('names its state before Open task and draws its dot', () => {
    draw(LIVE)
    const link = screen.getByRole('link', { name: `${STATUS.label} · Open task` })
    expect(link.getAttribute('href')).toBe('/tasks/run-7')
    const dot = link.querySelector('[data-slot="status-dot"]')!
    expect(dot.getAttribute('data-tone')).toBe(STATUS.tone)
    expect(dot.getAttribute('aria-hidden')).toBe('true')
  })

  it('shortens the label when compact and keeps the state in the accessible name', () => {
    draw(LIVE, { compact: true })
    const link = screen.getByRole('link', { name: `${STATUS.label} · Open task` })
    expect(link.textContent).toBe('Open task')
    expect(link.getAttribute('title')).toBe(`${STATUS.label} · Open task`)
  })

  it.each([[false, 'Open queued task'], [true, 'Open task']])('reads Open queued task behind a check when the list does not have it (compact: %s)', (compact, text) => {
    draw(QUEUED, { compact })
    const link = screen.getByRole('link', { name: 'Open queued task' })
    expect(link.getAttribute('href')).toBe('/tasks/run-8')
    expect(link.textContent).toBe(text)
    expect(link.querySelector('[data-slot="status-dot"]')).toBeNull()
  })
})

describe('Start task', () => {
  it.each<[string, ItemTaskState, boolean, string[]]>([
    ['no task', null, false, ['Start task']],
    ['a task that runs', LIVE, false, [`${STATUS.label} · Open task`]],
    ['a task that the list does not have', QUEUED, false, ['Open queued task']],
    ['a finished task', DONE, false, [`${DONE.status!.label} · Open task`, 'Start task']],
    ['a finished task, with room for one button', DONE, true, ['Open task']],
    ['a list of tasks that did not load', 'unknown', false, ['Start task']],
  ])('with %s', (_name, task, compact, shown) => {
    draw(task, { compact })
    expect([...document.querySelectorAll('a, button')].map((element) => element.textContent)).toEqual(shown)
  })

  it('opens the panel for the item, with only what the draft needs', () => {
    draw(null)
    fireEvent.click(startButton()!)
    expect(open).toHaveBeenCalledExactlyOnceWith('default', { kind: 'issue', number: 5067, title: 'Repair dead links', url: ISSUE.url })
  })

  it('opens nothing below a dialog', () => {
    vi.mocked(isNewTaskPanelCovered).mockReturnValue(true)
    draw(null)
    fireEvent.click(startButton()!)
    expect(open).not.toHaveBeenCalled()
  })

  it('waits for the list of tasks and says so', () => {
    draw('unknown')
    expect(startButton()!.disabled).toBe(true)
    expect(startButton()!.title).toBe('Waits for the tasks of this project. If a read fails, the page tries again.')
  })
})
