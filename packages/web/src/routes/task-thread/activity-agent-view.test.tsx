import { TOOL_STATUSES } from '@open-mercato/cezar-api-client/protocol/ui-events'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ApiRun, RunEvent, UiToolItem } from '@open-mercato/cezar-api-client'
import { createQueryClient } from '@/api/query-client'
import { seedRunners } from '@/test/runners.testkit'

import { ActivityAgent, ActivityAgentView, findActivityAgent, subagentStateText } from './activity-agent-view'
import type { SubagentSummary } from './subagent-dock'
import { reduceThread, THREAD_PERMISSION_STATUSES, type ThreadAsk, type ThreadEntry, type ThreadPermission } from './thread-state'

const PERMISSION_STATUS = Object.fromEntries(THREAD_PERMISSION_STATUSES.map(status => [status, status])) as { [Status in (typeof THREAD_PERMISSION_STATUSES)[number]]: Status }
const TOOL_STATUS = Object.fromEntries(TOOL_STATUSES.map(status => [status, status])) as { [Status in (typeof TOOL_STATUSES)[number]]: Status }

vi.mock('@/api/queries', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/queries')>(),
  useArtifactMetadata: () => ({ isPending: false, data: { artifact: { name: 'findings.html', title: 'Findings' } } }),
}))
vi.mock('./thread-task-metadata', () => ({ useThreadTaskMetadata: () => ({ taskTitles: {}, recipientBackends: {} }) }))

const FIXED_TIME = '2026-07-14T12:00:00.000Z'
beforeEach(() => { vi.useFakeTimers({ now: new Date(FIXED_TIME), toFake: ['Date'] }) })
afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

const run = (over: Partial<ApiRun> = {}): ApiRun => ({
  id: 'r1',
  title: 'Audit',
  workflow: 'quick-task',
  task: 'Audit',
  status: RUN_STATUS.running,
  createdAt: FIXED_TIME,
  tokensUsed: 0,
  archived: false,
  runner: 'claude',
  steps: [],
  ...over,
}) as ApiRun

const agent = (over: Partial<SubagentSummary> = {}): SubagentSummary => ({
  id: 'agent-1',
  title: 'Audit the auth flow',
  status: TOOL_STATUS.running,
  toolCalls: 2,
  ...over,
})

const toolChild = (id: string, title: string): UiToolItem => ({
  kind: 'tool', id, name: 'Bash', toolKind: 'execute', title, status: 'completed', parentItemId: 'agent-1',
})
const textChild = (id: string, text: string): ThreadEntry => ({ kind: 'message', id, role: 'assistant', text, parentItemId: 'agent-1' })

function wrap(ui: ReactNode) {
  return <QueryClientProvider client={seedRunners(createQueryClient())}><MemoryRouter initialEntries={['/p/demo/tasks/r1/overview/agent/agent-1']}><Routes><Route path="/p/:projectId/tasks/:id/*" element={ui} /></Routes></MemoryRouter></QueryClientProvider>
}
const view = (entries: readonly ThreadEntry[], over: Partial<SubagentSummary> = {}, record = run()) =>
  wrap(<ActivityAgentView run={record} agent={agent(over)} entries={entries} />)

const stream = () => document.querySelector('[data-slot="subagent-stream"]')
const state = () => document.querySelector('[data-slot="activity-agent-state"]')!.textContent

describe('the agent view inside Activity (hearsay-tools/squawk#4712) — the back row', () => {
  it('leads back to the Activity list and names the agent, its kind and its state', () => {
    render(view([], { agentType: 'general-purpose' }))
    expect(screen.getByRole('link', { name: 'Overview' }).getAttribute('href')).toBe('/p/demo/tasks/r1/overview')
    expect(screen.getByRole('heading', { level: 2 }).textContent).toContain('Audit the auth flow')
    // The state is words, never a hue alone: a glyph does not survive a screen reader.
    expect(state()).toBe('general-purpose · running')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('names a backend that declares no type (codex) a subagent', () => {
    render(view([], { agentType: undefined }))
    expect(state()).toBe('subagent · running')
  })

  it.each([
    ['completed', 'subagent · completed'],
    ['failed', 'subagent · failed'],
    ['declined', 'subagent · declined'],
    ['pending', 'subagent · pending'],
  ] as const)('says %s in words', (status, text) => {
    expect(subagentStateText(agent({ status }))).toBe(text)
  })

  it('says an agent the ended run left running never finished', () => {
    expect(subagentStateText(agent({ stalled: true }))).toBe('subagent · never finished')
  })
})

describe('the agent view inside Activity — the transcript', () => {
  it('renders exactly that agent’s children, in stream order', () => {
    render(view([textChild('c1', 'Scanning the auth middleware.'), toolChild('c2', 'Ran npm test')]))
    const text = stream()!.textContent!
    expect(text).toContain('Scanning the auth middleware.')
    // ToolCard renders the title as a bold verb and a mono detail: assert on the detail.
    expect(text).toContain('npm test')
    expect(text.indexOf('Scanning')).toBeLessThan(text.indexOf('npm test'))
  })

  it('shows the empty state for an agent with no attributed output (a codex review row)', () => {
    render(view([], { toolCalls: 0 }))
    expect(document.querySelector('[data-slot="subagent-empty"]')!.textContent).toContain('No attributed output')
  })

  it('renders output appended while it shows, and the new state of an agent that completes', () => {
    const entries = [toolChild('c1', 'Ran npm test')]
    const { rerender } = render(view(entries))
    expect(stream()!.textContent).not.toContain('npm run build')
    rerender(view([...entries, toolChild('c2', 'Ran npm run build')], { status: 'completed' }))
    expect(stream()!.textContent).toContain('npm run build')
    expect(state()).toBe('subagent · completed')
  })

  it("sends a report card to the report's tab", () => {
    render(view([textChild('report', '[findings](/p/demo/tasks/r1/files?artifact=11111111-1111-4111-8111-111111111111)')]))
    expect(screen.getByRole('link', { name: 'Read report' }).getAttribute('href'))
      .toBe('/p/demo/tasks/r1/report/11111111-1111-4111-8111-111111111111')
  })

  it("renders the subagent's pending question in place, with its answer controls", () => {
    const ask: ThreadAsk = {
      kind: 'ask', id: 'ask-1', resolved: false,
      questions: [{ question: 'Which store?', header: 'Store', options: [{ label: 'SQLite' }, { label: 'Files' }], multiSelect: false }],
    }
    render(view([ask]))
    expect(stream()!.textContent).toContain('Which store?')
    expect(screen.getByRole('button', { name: /SQLite/ })).toBeTruthy()
  })

  it("renders the subagent's pending permission request in place, with its choices while the session is open", () => {
    const permission: ThreadPermission = {
      kind: 'permission', id: 'permission:a', requestId: 'a', status: PERMISSION_STATUS.pending, title: 'Run this command?',
      options: [{ id: 'once', label: 'Allow once', kind: 'allow_once' }],
    }
    render(view([permission]))
    expect(screen.getByRole('button', { name: /Allow once/ })).toBeTruthy()
  })
})

/** Events as the store keeps them. */
const line = (seq: number, item: Record<string, unknown>): RunEvent =>
  ({ seq, ts: FIXED_TIME, type: 'item.completed', stepId: 'task', item }) as RunEvent
const spawn = line(1, { kind: 'tool', id: 'agent_a', name: 'Task', toolKind: 'task', title: 'Task: Audit the auth flow', status: TOOL_STATUS.running })
const child = (seq: number, item: Record<string, unknown>) => line(seq, { parentItemId: 'agent_a', ...item })
const firstTool = child(2, { kind: 'tool', id: 'tool_1', name: 'Bash', toolKind: 'execute', title: 'Ran first probe', status: 'completed' })
const message = child(3, { kind: 'message', id: 'msg_1', role: 'assistant', text: 'The middleware skips the token check.' })
/** The history holds all it can load. */
const LOADED = { currentComplete: true, canLoadOlder: false }
const secondTool = child(4, { kind: 'tool', id: 'tool_2', name: 'Bash', toolKind: 'execute', title: 'Ran second probe', status: 'completed' })

describe('the agent view on a cold load (hearsay-tools/squawk#2463)', () => {
  it('shows the agent message the history page holds between the tools the current state holds', () => {
    const thread = reduceThread([message, secondTool])
    const currentThread = reduceThread([spawn, firstTool, secondTool])
    const found = findActivityAgent(run(), 'agent_a', thread, currentThread, LOADED)
    if (found.state !== 'found') throw new Error('agent_a not found')
    render(wrap(<ActivityAgent run={run()} agent={found.agent} thread={thread} currentThread={currentThread} />))
    const text = stream()?.textContent ?? ''
    const order = ['first probe', 'The middleware skips the token check.', 'second probe'].map(part => text.indexOf(part))
    expect(order.every(index => index >= 0)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(text.split('The middleware skips the token check.')).toHaveLength(2)
  })
})

describe('which agent a route names (hearsay-tools/squawk#4712)', () => {
  const currentThread = reduceThread([spawn, firstTool])

  it('finds an agent of the task, with the summary its row shows', () => {
    expect(findActivityAgent(run(), 'agent_a', currentThread, currentThread, LOADED)).toMatchObject({
      state: 'found', agent: { id: 'agent_a', title: 'Audit the auth flow', toolCalls: 1 },
    })
  })

  it('waits for the current state while it may still hold the agent', () => {
    expect(findActivityAgent(run(), 'agent_b', currentThread, currentThread, { currentComplete: false, canLoadOlder: false })).toEqual({ state: 'loading' })
  })

  it('waits while an older page may still hold the agent', () => {
    expect(findActivityAgent(run(), 'agent_b', currentThread, currentThread, { currentComplete: true, canLoadOlder: true })).toEqual({ state: 'loading' })
  })

  it('names no agent once the current state has loaded without it', () => {
    expect(findActivityAgent(run(), 'agent_b', currentThread, currentThread, LOADED)).toEqual({ state: 'missing' })
  })

  it('marks an agent the ended run left running as stalled', () => {
    const found = findActivityAgent(run({ status: RUN_STATUS.failed }), 'agent_a', currentThread, currentThread, LOADED)
    expect(found).toMatchObject({ state: 'found', agent: { stalled: true } })
  })
})

/** A later turn: the compact context prunes the settled fan-out before it (hearsay-tools/squawk#4712). */
const laterTurn = line(6, { kind: 'message', id: 'msg_main', role: 'assistant', text: 'All agents reported.' })
const settledSpawn = line(5, { kind: 'tool', id: 'agent_a', name: 'Task', toolKind: 'task', title: 'Task: Audit the auth flow', status: TOOL_STATUS.completed })

describe('an agent of a settled fan-out after a later turn (hearsay-tools/squawk#4712)', () => {
  const thread = reduceThread([spawn, firstTool, message, settledSpawn, laterTurn])
  const prunedCurrent = reduceThread([laterTurn])

  it('is found in the loaded pages when the current state no longer holds it', () => {
    expect(findActivityAgent(run(), 'agent_a', thread, prunedCurrent, LOADED)).toMatchObject({
      state: 'found', agent: { id: 'agent_a', title: 'Audit the auth flow', status: 'completed' },
    })
  })

  it('shows its transcript from the loaded pages', () => {
    const found = findActivityAgent(run(), 'agent_a', thread, prunedCurrent, LOADED)
    if (found.state !== 'found') throw new Error('agent_a not found')
    render(wrap(<ActivityAgent run={run()} agent={found.agent} thread={thread} currentThread={prunedCurrent} />))
    const text = stream()?.textContent ?? ''
    expect(text).toContain('first probe')
    expect(text).toContain('The middleware skips the token check.')
    expect(text).not.toContain('All agents reported.')
  })
})
