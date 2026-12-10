// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import {
  STANDALONE_ASK_TAB_ID,
  openDockQuestion,
  resetCardDockMemoryForTests,
  useCardDockState,
} from '@/lib/card-dock-state'
import type { ThreadAsk } from './thread-state'

afterEach(() => {
  cleanup()
  resetCardDockMemoryForTests()
  vi.unstubAllGlobals()
})

const askFor = (id: string): ThreadAsk => ({
  kind: 'ask',
  id,
  resolved: false,
  questions: [{ header: 'Choice', question: 'Pick one?', options: [{ label: 'A' }, { label: 'B' }] }],
})

const runFor = (id: string): ApiRun => ({
  id,
  title: 'Task',
  task: 'Task',
  workflow: 'quick-task',
  runner: 'claude',
  status: RUN_STATUS.waiting,
  createdAt: '2026-12-10T10:00:00.000Z',
  tokensUsed: 0,
  archived: false,
  steps: [],
})

describe('ThreadDecisionZone dock memory (replaces usePendingAskFold)', () => {
  it('starts a pending ask folded on a phone and keeps it open after tapping the Question tab or remounting', () => {
    const run = runFor('run-phone-1')
    const ask = askFor('first-1')
    const first = renderHook(() => useCardDockState(run, 'thread', true, { ask }))
    expect(first.result.current.panelTab).toBeUndefined()

    act(() => first.result.current.clickTab(first.result.current.model.tabs[0]!))
    expect(first.result.current.panelTab?.id).toBe(STANDALONE_ASK_TAB_ID)
    first.unmount()

    const remounted = renderHook(() => useCardDockState(run, 'thread', true, { ask }))
    expect(remounted.result.current.panelTab?.id).toBe(STANDALONE_ASK_TAB_ID)
  })

  it('keeps two runs apart even when their ask ids match', () => {
    const ask = askFor('codex-1')
    const runA = runFor('run-a')
    const runB = runFor('run-b')
    const first = renderHook(() => useCardDockState(runA, 'thread', true, { ask }))
    act(() => openDockQuestion('run-a', runA, { ask }))
    expect(first.result.current.panelTab?.id).toBe(STANDALONE_ASK_TAB_ID)

    const second = renderHook(() => useCardDockState(runB, 'thread', true, { ask }))
    expect(second.result.current.panelTab).toBeUndefined()
  })

  it('folds on desktop when clicking the active tab and reopens via openDockQuestion', () => {
    const run = runFor('run-desk-1')
    const ask = askFor('desk-1')
    const hook = renderHook(() => useCardDockState(run, 'thread', false, { ask }))
    expect(hook.result.current.panelTab?.id).toBe(STANDALONE_ASK_TAB_ID)

    act(() => hook.result.current.clickTab(hook.result.current.activeTab!))
    expect(hook.result.current.panelTab).toBeUndefined()

    act(() => openDockQuestion('run-desk-1', run, { ask }))
    expect(hook.result.current.panelTab?.id).toBe(STANDALONE_ASK_TAB_ID)
  })
})
