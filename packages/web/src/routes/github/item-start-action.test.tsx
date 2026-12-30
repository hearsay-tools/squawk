import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { GithubItem } from '@open-mercato/cezar-api-client'
import { githubItemSchema } from '@open-mercato/cezar-api-client/contract/github'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { isNewTaskPanelCovered } from '@/lib/new-task-panel'
import { runStatusPresentation, type StatusPresentation } from '@/lib/status-semantics'

import { ItemStartAction, RowActions } from './item-start-action'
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
    expect(startButton()!.title).toBe('Waits for the tasks of this project. If a read fails, use Retry or Retry reading tasks.')
  })
})

describe('one primary action per row', () => {
  it.each<[string, ItemTaskState, string, boolean]>([
    ['no task or archived only', null, 'Start task', false],
    ['not read', 'unknown', 'Start task', false],
    ['just started', QUEUED, 'Open task', false],
    ['running', LIVE, 'Open task', false],
    ['finished', DONE, 'Open task', true],
  ])('issue with %s', (_case, task, action, menu) => {
    const { container } = render(<MemoryRouter><RowActions item={ISSUE} task={task} detailPath="/github/issues/5067" /></MemoryRouter>)
    expect(container.textContent).toBe(action)
    expect(container.querySelector('[data-slot="status-dot"]')).toBeNull()
    expect(container.querySelector('button:disabled') !== null).toBe(task === 'unknown')
    expect(container.querySelector('[aria-haspopup="menu"]') !== null).toBe(menu)
  })

  it.each<[string, ItemTaskState, boolean, string, boolean]>([
    ['active beats failure', LIVE, true, 'Open task', false],
    ['just started', QUEUED, false, 'Open task', false],
    ['no failure known', null, false, 'Review', false],
    ['failed or conflicting', null, true, 'Start task', false],
    ['tasks not read', 'unknown', true, 'Start task', false],
    ['finished', DONE, false, 'Review', true],
    ['finished but failing', DONE, true, 'Start task', true],
  ])('PR: %s', (_case, task, blocked, action, menu) => {
    const { container } = render(<MemoryRouter><RowActions item={{ ...ISSUE, kind: githubItemSchema.shape.kind.enum.pr }} task={task} blocked={blocked} detailPath="/github/prs/5067" /></MemoryRouter>)
    expect(container.textContent).toBe(action)
    expect(container.querySelector('[data-slot="status-dot"]')).toBeNull()
    expect(container.querySelector('button:disabled') !== null).toBe(task === 'unknown')
    if (action === 'Review') expect(container.querySelector('a')?.getAttribute('href')).toBe('/github/prs/5067')
    expect(container.querySelector('[aria-haspopup="menu"]') !== null).toBe(menu)
  })
})

it('starts another issue task only from the finished task menu', async () => {
  render(<MemoryRouter><RowActions item={ISSUE} task={DONE} detailPath="/github/issues/5067" /></MemoryRouter>)
  fireEvent.keyDown(screen.getByRole('button', { name: /More actions/ }), { key: 'Enter' })
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Start task' }))
  await waitFor(() => expect(open).toHaveBeenCalledOnce())
})

it('links the finished PR task from the menu, not a second start or a merge', async () => {
  const item = { ...ISSUE, kind: githubItemSchema.shape.kind.enum.pr }
  render(<MemoryRouter><RowActions item={item} task={DONE} detailPath="/github/prs/5067" /></MemoryRouter>)
  fireEvent.keyDown(screen.getByRole('button', { name: /More actions/ }), { key: 'Enter' })
  const menu = await screen.findByRole('menuitem')
  expect(menu.textContent).toBe('Open task')
  expect(menu.getAttribute('href')).toBe('/tasks/run-7')
})

it.each([false, true])('keeps the finished row task but blocks starts after a read failure (PR: %s)', async pr => {
  const item = pr ? { ...ISSUE, kind: githubItemSchema.shape.kind.enum.pr } : ISSUE
  render(<MemoryRouter><RowActions item={item} task={{ ...DONE, readFailed: true }} blocked detailPath="/github" /></MemoryRouter>)
  fireEvent.keyDown(screen.getByRole('button', { name: /More actions/ }), { key: 'Enter' })
  const menu = await screen.findByRole('menuitem')
  const link = pr ? menu : document.querySelector('[data-action="gh-row-view-task"]')!
  expect(link.getAttribute('href')).toBe('/tasks/run-7')
  const start = pr ? document.querySelector('[data-action="gh-row-start"]')! : menu
  expect(start.textContent).toBe('Start task')
  expect(start.getAttribute('title')).toMatch(/Retry reading tasks/)
  expect(start.matches(':disabled, [aria-disabled="true"]')).toBe(true)
})
