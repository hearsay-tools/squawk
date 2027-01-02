// @vitest-environment jsdom -- Session activity disclosures and project subscriptions
import { Profiler, useEffect } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeRunEvent, makeRunRecord, makeStepState, RUN_STATUS, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { makePrWait, makeWorkerWait, WAIT_KIND, WAIT_PHASE } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { taskStageSchema } from '@open-mercato/cezar-api-client/contract/run-status'
import { PLAN_STATUSES } from '@open-mercato/cezar-api-client/protocol/ui-events'
import type { ApiRun, PlanEntry } from '@open-mercato/cezar-api-client'
import { reportHostConnected, reportHostGatewayError, reportMainServerAnswer, resetHostConnectionForTests } from '@/api/host-connection'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { ServerOfflineContext } from '@/api/server-connection'
import { ProjectScopeProvider } from '@/api/project-scope-context'
import { createQueryClient } from '@/api/query-client'
import { queryKeys } from '@/api/query-keys'
import { seedRunners } from '@/test/runners.testkit'
import { iso, project, run, snapshot } from '../working/activity.testkit'
import { resetActivityDisclosureForTests, RunActivityDock } from './run-activity-dock'
import { ThreadRightContext, threadRight } from './preview/thread-right'
import { ThreadStageScope } from './thread-stage'
import { ThreadFactsColumn } from './thread-facts-column'
import { reduceThread } from './thread-state'

const live = vi.hoisted(() => ({ read: vi.fn(), available: vi.fn(), reason: vi.fn() }))
vi.mock('@/api/activity-live', async importOriginal => ({ ...await importOriginal<typeof import('@/api/activity-live')>(), useActivityLive: live.read }))
vi.mock('@/lib/capabilities', async importOriginal => ({ ...await importOriginal<typeof import('@/lib/capabilities')>(), useActivityAvailability: live.available }))
vi.mock('@/api/live-resources', async importOriginal => ({ ...await importOriginal<typeof import('@/api/live-resources')>(), useQueueReason: live.reason }))

const active = makeRunRecord({ status: RUN_STATUS.running, startedAt: iso(-60_000), steps: [makeStepState({ name: 'Write notes' })], branch: 'notes', baseBranch: 'main', worktreePath: '/work', costUsd: 1.24 })
const owned = { kind: 'owned', resourceId: active.id, path: '/work', branch: 'notes' } as const
const worker = {
  role: 'worker', permissions: [], parentRunId: 'parent',
  workspace: { ...owned, kind: 'owned-isolated', ownerRunId: active.id, baselineSha: 'a'.repeat(40) },
} satisfies ApiRun['delegation']
const shared = { ...worker, workspace: { kind: 'shared', hostRunId: 'parent', ownerRunId: 'parent', resourceId: 'parent', path: '/work', baselineSha: worker.workspace.baselineSha } } satisfies ApiRun['delegation']
const startedStep = makeStepState({ startedAt: iso(-30_000), sessionId: 'notes' })
const resumable = { status: RUN_STATUS.done, steps: [startedStep], cliResumeCommand: 'claude --resume notes' }
const other = { ...active, id: 'another-task' }
const data = snapshot(project({ tasks: [run({ runId: active.id, stage: taskStageSchema.enum.build }), run({ runId: other.id, stage: taskStageSchema.enum.verify })] }))
const commits: string[] = []
const defaultThread = reduceThread([
  makeRunEvent({ type: 'turn.started', turnId: 'turn' }),
  makeRunEvent({ type: 'item.completed', item: { id: 'notes', kind: 'tool', name: 'Task', toolKind: 'task', title: 'Review notes', status: 'completed' } }),
  makeRunEvent({ type: 'plan.updated', entries: [{ content: 'Draft notes', status: 'completed' }] }),
])

function show(task: ApiRun = active, complete = true, costs = true, thread = defaultThread) {
  const client = createQueryClient()
  client.setDefaultOptions({ queries: { retry: false, enabled: false } })
  seedRunners(client)
  client.setQueryData(queryKeys.health, { capabilities: { costMetrics: costs } })
  const view = (run: ApiRun | null, currentComplete: boolean, panel = false, offline = false) => (
    <QueryClientProvider client={client}>
      <ProjectScopeProvider projectId="cezarion">
        <MemoryRouter><ServerOfflineContext.Provider value={offline}>
          <ThreadRightContext.Provider value={threadRight({ route: 'session', side: panel ? 'changes' : null, width: 1188, choice: null })}>
            <ThreadStageScope run={run ?? undefined}>
              {run && <Profiler id="column" onRender={() => commits.push(currentStage()?.textContent ?? '')}>
                {panel ? <RunActivityDock run={run} currentThread={thread} presentation="panel" /> :
                  <ThreadFactsColumn key={run.id} run={run} thread={thread} currentThread={thread} currentComplete={currentComplete} />}
              </Profiler>}
            </ThreadStageScope>
          </ThreadRightContext.Provider>
        </ServerOfflineContext.Provider></MemoryRouter>
      </ProjectScopeProvider>
    </QueryClientProvider>
  )
  const page = render(view(task, complete))
  return (next: ApiRun | null = task, ready = true, panel = false, offline = false) => page.rerender(view(next, ready, panel, offline))
}

const row = (name: string) => document.querySelector<HTMLButtonElement>(`[data-slot="run-activity-${name}"] > button`)
const currentStage = () => document.querySelector('[aria-current="step"]')

beforeEach(() => {
  live.read.mockReturnValue({ dataUpdatedAt: 0 })
  commits.length = 0
})

afterEach(() => {
  cleanup()
  resetHostContextForTests()
  resetHostConnectionForTests()
  vi.resetAllMocks()
  resetActivityDisclosureForTests()
})

describe('Task facts beside the conversation', () => {
  it('watches the project only for an available stage and drops it on loss without losing the other rows', () => {
    live.available.mockReturnValue('absent')
    live.read.mockReturnValue({ data, isFetchedAfterMount: true, dataUpdatedAt: 1 })
    const update = show()
    const scope = { kind: 'project', projectId: 'cezarion' }
    expect(live.read).toHaveBeenLastCalledWith(scope, false)
    expect(currentStage()).toBeNull()
    live.available.mockReturnValue('available')
    for (const feed of [{}, { data, isFetchedAfterMount: false }, { isFetchedAfterMount: true, isError: true }]) {
      live.read.mockReturnValue(feed)
      update()
      expect(currentStage()).toBeNull()
    }
    live.read.mockReturnValue({ data, isFetchedAfterMount: true })
    update()
    expect(live.read).toHaveBeenLastCalledWith(scope, true)
    expect(currentStage()?.textContent).toContain('Build (current stage)')
    live.read.mockReturnValue({ data, isFetchedAfterMount: true, isError: true })
    update()
    expect(currentStage()).toBeNull()
    expect(screen.getByRole('region', { name: 'Task facts' }).textContent).toContain('Started')
    expect(row('workspace')?.textContent).toContain('No pull request')
    expect(row('usage')?.textContent).toContain('$1.24')
    update({ ...active, status: RUN_STATUS.done })
    expect(live.read).toHaveBeenLastCalledWith(scope, false)
  })

  it('marks cached facts during server loss and waits for fresh stage data', () => {
    live.available.mockReturnValue('available')
    const answer = { data, isFetchedAfterMount: true, dataUpdatedAt: 1 }
    live.read.mockReturnValue(answer)
    const update = show()
    expect(currentStage()).not.toBeNull()
    update(active, true, false, true)
    expect(currentStage()).toBeNull()
    expect(screen.getByText('Last known facts')).toBeTruthy()
    expect(row('usage')).not.toBeNull()
    update()
    expect(screen.queryByText('Last known facts')).toBeNull()
    expect(currentStage()).toBeNull()
    live.read.mockReturnValue({ ...answer, dataUpdatedAt: 2 })
    update()
    expect(currentStage()?.textContent).toContain('Build')
  })

  it.each(['browser', 'host'])('releases the stage while the %s is offline and waits for another answer', source => {
    if (source === 'host') initHostContext({ pathname: '/h/remote/p/cezarion/' })
    const connect = (online: boolean) => act(() => {
      if (source === 'browser') window.dispatchEvent(new Event(online ? 'online' : 'offline'))
      else if (online) reportHostConnected('remote')
      else reportHostGatewayError('remote', 'host-paused')
    })
    live.available.mockReturnValue('available')
    const answer = { data, isFetchedAfterMount: true, dataUpdatedAt: 1 }
    live.read.mockReturnValue(answer)
    const update = show()
    expect(currentStage()).not.toBeNull()
    connect(false)
    expect(live.read).toHaveBeenLastCalledWith({ kind: 'project', projectId: 'cezarion' }, false)
    expect(currentStage()).toBeNull()
    expect(row('usage')).not.toBeNull()
    connect(true)
    expect(currentStage()).toBeNull()
    expect(document.querySelector('[aria-label="Task stages"]')?.getAttribute('aria-hidden')).toBe('true')
    live.read.mockReturnValue({ ...answer, dataUpdatedAt: 2 })
    update()
    expect(currentStage()?.textContent).toContain('Build')
    connect(false)
    connect(true)
    live.read.mockReturnValue({ ...answer, dataUpdatedAt: 2, isError: true })
    update()
    expect(document.querySelector('[aria-label="Task stages"]')).toBeNull()
  })

  it('shows the stage again when the server answers an offline browser', () => {
    live.available.mockReturnValue('available')
    const answer = { data, isFetchedAfterMount: true, dataUpdatedAt: 1 }
    live.read.mockReturnValue(answer)
    const update = show()
    act(() => { window.dispatchEvent(new Event('offline')) })
    expect(currentStage()).toBeNull()
    act(() => reportMainServerAnswer(true))
    expect(live.read).toHaveBeenLastCalledWith({ kind: 'project', projectId: 'cezarion' }, true)
    live.read.mockReturnValue({ ...answer, dataUpdatedAt: 2 })
    update()
    expect(currentStage()?.textContent).toContain('Build')
  })

  it('reserves the stage bar only while the first answer is pending', () => {
    live.available.mockReturnValue('available')
    const update = show()
    const bar = () => document.querySelector('[aria-label="Task stages"]')
    expect(bar()?.getAttribute('aria-hidden')).toBe('true')
    expect(bar()?.classList.contains('invisible')).toBe(true)
    live.read.mockReturnValue({ isError: true })
    update()
    expect(bar()).toBeNull()
    live.read.mockReturnValue({ data: snapshot(project()), isFetchedAfterMount: true })
    update()
    expect(bar()).toBeNull()
  })

  it('keeps one feed and commits the new stage immediately across a task switch', () => {
    const subscribe = vi.fn()
    const release = vi.fn()
    live.available.mockReturnValue('available')
    live.read.mockImplementation(function useFeed({ projectId }: { projectId: string }, enabled: boolean) {
      useEffect(() => {
        if (!enabled) return
        subscribe(projectId)
        return release
      }, [projectId, enabled])
      return { data, isFetchedAfterMount: true, dataUpdatedAt: 1 }
    })
    const update = show()
    expect(currentStage()?.textContent).toContain('Build')
    update(null)
    commits.length = 0
    update(other)
    expect(commits.length).toBeGreaterThan(0)
    for (const stage of commits) expect(stage).toContain('Verify')
    expect(subscribe).toHaveBeenCalledOnce()
    expect(release).not.toHaveBeenCalled()
    update(other, true, true)
    expect(release).toHaveBeenCalledOnce()
    update(other)
    expect(currentStage()).toBeNull()
  })

  it('adds subagents and plan only with a complete current thread, keeping the open Agent row and single step', () => {
    const update = show(active, false, false)
    const agent = row('usage')!
    expect(agent.textContent).not.toContain('$')
    expect(agent.getAttribute('aria-expanded')).toBe('false')
    expect(row('workflow')).toBeNull()
    expect(row('subagents')).toBeNull()
    expect(row('plan')).toBeNull()
    fireEvent.click(agent)
    expect(screen.getByText('Write notes')).toBeTruthy()
    update()
    expect(row('usage')).toBe(agent)
    expect(row('subagents')?.textContent).toContain('1 completed')
    expect(row('plan')?.textContent).toContain('1 of 1 complete')
    expect(agent.getAttribute('aria-expanded')).toBe('true')
    update(active, true, true)
    expect(row('usage')?.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(row('usage')!)
    update()
    expect(row('usage')?.getAttribute('aria-expanded')).toBe('false')
  })

  it('keeps an entirely cancelled plan reachable with the desktop dock count but hides an empty plan', () => {
    const plan = (entries: PlanEntry[]) => reduceThread([makeRunEvent({ type: 'plan.updated', entries })])
    const status = PLAN_STATUSES.find(value => value === 'cancelled')!
    const update = show(active, false, true, plan([{ content: 'Send notes', status }]))
    expect(row('plan')).toBeNull()
    update()
    const button = screen.getByRole('button', { name: /Plan.*0 of 0 complete/ })
    fireEvent.click(button)
    expect(screen.getByText('Send notes').closest('li')?.dataset.status).toBe('cancelled')
    update(null)
    show(active, true, true, plan([]))
    expect(row('plan')).toBeNull()
  })

  it('opens Waits for both a wait action and the worker update still owed', async () => {
    const pr = makePrWait()
    show({ ...active, delegation: worker, waits: [makeWorkerWait({ phase: WAIT_PHASE.resolved }), pr], waitDisplay: {
      open: [{ id: pr.id, waitId: pr.id, kind: WAIT_KIND.pr, icon: WAIT_KIND.pr, slot: 'ci-wait-status', label: 'PR checks',
        actions: [{ id: 'stop-watching', label: 'Stop watching PR' }] }], settled: [],
    } })
    fireEvent.click(screen.getByRole('button', { name: /Waits/ }))
    expect(screen.getByText(/Worker update queued for the parent/)).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for PR checks' }), { key: 'Enter' })
    expect(await screen.findByRole('menuitem', { name: 'Stop watching PR' })).toBeTruthy()
  })

  const cases: [string, Partial<ApiRun>, 'none' | 'present' | 'removed'][] = [
    ['queued legacy task', { status: RUN_STATUS.queued, startedAt: undefined }, 'none'],
    ['requeued legacy task', { status: RUN_STATUS.queued }, 'none'],
    ['started legacy task', {}, 'removed'],
    ['finished legacy task', { status: RUN_STATUS.done, startedAt: undefined, finishedAt: iso(0) }, 'removed'],
    ['owned launch before creation', { workspace: owned }, 'none'],
    ['worker launch before creation', { delegation: worker }, 'none'],
    ['creation failed before a step began', { workspace: owned, status: RUN_STATUS.failed,
      steps: [makeStepState({ status: STEP_STATUS.failed, iterations: 0, finishedAt: iso(0), error: 'worktree creation failed' })] }, 'none'],
    // oxlint-disable-next-line cez/test-enum-literal -- Worktree setup has its own lifecycle, independent of run and step status.
    ['owned after setup', { workspace: owned, worktreeSetup: { status: 'done', startedAt: iso(-30_000) } }, 'removed'],
    ['owned after a step', { workspace: owned, steps: [startedStep] }, 'removed'],
    ['owned with recorded changes', { workspace: owned, diffStat: { adds: 3, dels: 0, files: 1 } }, 'removed'],
    ['worker cleanup in progress', { delegation: { ...worker, destroy: { requestedAt: iso(0), phase: 'cleaning', remaining: ['worktree'] } }, worktreePath: '/work' }, 'present'],
    ['worker cleanup complete', { delegation: { ...worker, destroy: { requestedAt: iso(0), phase: 'complete', remaining: [] } }, worktreePath: '/work' }, 'removed'],
    ['worker cleanup without a path', { delegation: { ...worker, destroy: { requestedAt: iso(0), phase: 'complete', remaining: [] } } }, 'removed'],
    ['reclaimed', { workspace: owned, worktreePath: '/work', worktreeReclaimedAt: iso(0) }, 'removed'],
    ['restored', { workspace: owned, worktreePath: '/work' }, 'present'],
    ['unknown delegation', { delegation: { role: 'invalid' } }, 'none'],
    ['legacy project task', { worktree: false }, 'none'],
    ['resumable project task', { ...resumable, workspace: { kind: 'project' } }, 'none'],
    ['project session without a copyable command', { ...resumable, cliResumeCommand: undefined, worktree: false }, 'none'],
    ['resumable shared worker', { ...resumable, delegation: shared, worktreePath: '/work' }, 'none'],
  ]
  it.each(cases)('uses the same worktree state for Branch and its details: %s', async (_label, fields, state) => {
    const task = { ...active, worktreePath: undefined, branch: undefined, steps: [], ...fields }
    const update = show(task)
    expect(Boolean(row('workspace'))).toBe(state !== 'none')
    if (state === 'none' && task.steps[0]?.sessionId) {
      fireEvent.click(row('usage')!)
      expect(screen.queryByText('Worktree removed')).toBeNull()
      expect(screen.queryByText('Copy worktree path')).toBeNull()
      expect(Boolean(screen.queryByText('Copy resume command'))).toBe(Boolean(task.cliResumeCommand))
      fireEvent.keyDown(screen.getByRole('button', { name: 'Open in…' }), { key: 'Enter' })
      expect(await screen.findByRole('menuitem', { name: 'Terminal (resume session)' })).toBeTruthy()
      return
    }
    // A created PR makes the same details reachable even when the folder was never created.
    if (state === 'none') update({ ...task, pullRequestUrl: 'https://github.com/acme/app/pull/42' })
    fireEvent.click(row('workspace')!)
    expect(Boolean(screen.queryByText('Worktree removed'))).toBe(state === 'removed')
    expect(Boolean(screen.queryByText('Copy worktree path'))).toBe(state === 'present')
  })

  it('keeps the path and tools until removal of an owned worktree completes', () => {
    const owner: ApiRun = { ...active, status: RUN_STATUS.done, workspace: owned, steps: [startedStep] }
    const update = show({ ...owner, workspaceRemoval: { mode: 'remove', requestedAt: iso(0) } })
    fireEvent.click(row('workspace')!)
    expect(screen.getByText('/work')).toBeTruthy()
    expect(document.querySelector('[data-slot="workspace-tools"]')).not.toBeNull()
    update({ ...owner, branch: undefined, worktreePath: undefined })
    expect(screen.getByText('Worktree removed')).toBeTruthy()
    expect(document.querySelector('[data-slot="workspace-tools"]')).toBeNull()
  })

  it('never reports a removed worktree for a project task with a created pull request', () => {
    show({ ...active, worktree: false, branch: undefined, worktreePath: undefined, pullRequestUrl: 'https://github.com/acme/app/pull/42' })
    fireEvent.click(row('workspace')!)
    expect(screen.getByText('main')).toBeTruthy()
    expect(screen.queryByText('Worktree removed')).toBeNull()
  })

  it('shows workflow details for several steps and keeps the base but no folder tools after removal', () => {
    show({ ...active, steps: [...active.steps, makeStepState()], worktreeReclaimedAt: iso(0) })
    expect(row('workflow')?.textContent).toContain(active.workflow)
    fireEvent.click(row('workspace')!)
    expect(screen.getByText('main')).toBeTruthy()
    expect(screen.getByText('Worktree removed')).toBeTruthy()
    expect(document.querySelector('[data-slot="workspace-tools"]')).toBeNull()
  })

  it('names the last stage Land in the heading and the strip', () => {
    live.available.mockReturnValue('available')
    const landing = snapshot(project({ tasks: [run({ runId: active.id, stage: taskStageSchema.enum.deliver })] }))
    live.read.mockReturnValue({ data: landing, isFetchedAfterMount: true, dataUpdatedAt: 1 })
    show()
    const stage = document.querySelector('[data-slot="task-stage"]')
    expect(stage?.firstElementChild?.textContent).toMatch(/^Land/)
    expect(currentStage()?.textContent).toMatch(/^Land/)
    expect(stage?.textContent).not.toMatch(/deliver/i)
  })

  it('shows both start and queue reason when queued again', () => {
    live.reason.mockReturnValue('project-cap')
    show({ ...active, status: RUN_STATUS.queued })
    expect(document.querySelector('[data-slot="task-stage"]')?.textContent).toMatch(/Started .*Waiting for project slots/)
  })
})
