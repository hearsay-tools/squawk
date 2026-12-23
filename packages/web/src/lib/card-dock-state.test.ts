// @vitest-environment jsdom -- uses Testing Library renderHook
// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiRun, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { ThreadAsk } from '@/routes/task-thread/thread-state'
import {
  TODO_TAB_ID,
  arrivalTabId,
  buildDockModel,
  nextTabAfterOwnSettle,
  nextTabAfterSettle,
  openDockQuestion,
  remainingTabsWithoutCard,
  resetCardDockMemoryForTests,
  standaloneAskTabId,
  truncateDockLabel,
  useCardDockState,
} from './card-dock-state'

const CARD_OPEN: SupervisorCard['phase'] = 'open'

const mkCard = (id: string, over: Partial<SupervisorCard> = {}): SupervisorCard => ({
  id,
  kind: 'manual',
  authority: 'supervisor',
  blocking: false,
  notify: 'while-open',
  phase: CARD_OPEN,
  title: 'Manual item',
  payload: {},
  createdAt: '2026-12-10T10:00:00.000Z',
  updatedAt: '2026-12-10T10:00:00.000Z',
  createdByRunId: 'run-1',
  ...over,
})

const mkRun = (id: string, cards: SupervisorCard[], cardUis?: Record<string, CardUiDescriptor>): ApiRun => ({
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
  cards,
  cardUis,
})

const ask: ThreadAsk = {
  kind: 'ask',
  id: 'ask-1',
  askSeq: 3,
  resolved: false,
  questions: [{ header: 'Env', question: 'Deploy target?', options: [{ label: 'Staging' }, { label: 'Prod' }] }],
}

const questionUi: CardUiDescriptor = {
  view: { id: 'question' },
  tabLabel: 'Question',
  submitLabel: 'Answer',
  fields: [{ id: 'q_0', type: 'single_select', label: 'Deploy target?', options: [{ value: 'Staging', label: 'Staging' }, { value: 'Prod', label: 'Prod' }] }],
}

const checklistUi: CardUiDescriptor = {
  view: { id: 'checklist' },
  submitLabel: 'Done',
  fields: [],
}

const startUi: CardUiDescriptor = {
  tabLabel: 'Start task',
  submitLabel: 'Start',
  fields: [{ id: 'task', type: 'text', label: 'Task', defaultValue: 'Run checks', required: true }],
}

afterEach(() => {
  cleanup()
  resetCardDockMemoryForTests()
  vi.restoreAllMocks()
})

describe('buildDockModel and label rules', () => {
  it('orders blocking cards, non-blocking operator cards, other non-blocking cards, then To do (blocking first inside To do)', () => {
    const q = mkCard('c-q', { kind: 'question', blocking: true, title: 'Target', payload: { askRequestId: ask.id } })
    const op = mkCard('c-op', { kind: 'start_task', authority: 'operator', title: 'Launch smoke' })
    const other = mkCard('c-other', { kind: 'custom', authority: 'supervisor', title: 'A very long custom card title exceeding twenty four characters' })
    const m1 = mkCard('c-m1', { title: 'Non-blocking manual 1' })
    const m2 = mkCard('c-m2', { blocking: true, title: 'Blocking manual' })
    const m3 = mkCard('c-m3', { title: 'Non-blocking manual 2' })
    const run = mkRun('run-order', [m1, other, op, m2, q, m3], {
      'c-q': questionUi,
      'c-op': startUi,
      'c-m1': checklistUi,
      'c-m2': checklistUi,
      'c-m3': checklistUi,
    })

    const model = buildDockModel(run, { ask })
    expect(model.totalItemCount).toBe(6)
    expect(model.blockingCount).toBe(2)
    expect(model.tabs.map((t) => t.id)).toEqual(['c-q', 'c-op', 'c-other', TODO_TAB_ID])
    expect(model.tabs.map((t) => t.label)).toEqual([
      'Question',
      'Start task',
      truncateDockLabel(other.title, 24),
      'To do',
    ])
    expect(model.tabs.map((t) => t.blocking)).toEqual([true, false, false, true])

    const todoTab = model.tabs[3]!
    expect(todoTab.kind).toBe('todo')
    if (todoTab.kind === 'todo') {
      expect(todoTab.count).toBe(3)
      expect(todoTab.cards.map((e) => e.card.id)).toEqual(['c-m2', 'c-m1', 'c-m3'])
    }
  })

  it('labels a task-launch card with the task name only: the Title field, else the card title without "Start: "', () => {
    const launchUi = (title: string): CardUiDescriptor => ({
      view: { id: 'task-launch' },
      tabLabel: 'Start task',
      submitLabel: 'Start task',
      fields: [
        { id: 'task', type: 'text', label: 'Task prompt', defaultValue: 'Run checks', required: true },
        { id: 'title', type: 'text', label: 'Title', defaultValue: title },
      ],
    })
    const titled = mkCard('c-titled', { kind: 'start_task', authority: 'operator', title: 'Start: Card title' })
    const untitled = mkCard('c-untitled', { kind: 'start_task', authority: 'operator', title: 'Start: PR watch label' })
    const run = mkRun('run-name', [titled, untitled], { 'c-titled': launchUi('Typed name'), 'c-untitled': launchUi('') })
    expect(buildDockModel(run).tabs.map((t) => t.label)).toEqual(['Typed name', 'PR watch label'])
  })

  it('disambiguates duplicate tabLabels with a short card title', () => {
    const s1 = mkCard('c-s1', { kind: 'start_task', authority: 'operator', title: 'Run nightly smoke suite' })
    const s2 = mkCard('c-s2', { kind: 'start_task', authority: 'operator', title: 'Update release notes' })
    const run = mkRun('run-dup', [s1, s2], { 'c-s1': startUi, 'c-s2': startUi })
    const model = buildDockModel(run)
    expect(model.tabs.map((t) => t.label)).toEqual([
      'Start task · Run nightly smoke s…',
      'Start task · Update release notes',
    ])
  })

  it('appends numeric suffixes when duplicate cards share the same title and opens the targeted question via openDockQuestion (hearsay-tools/squawk#5232)', () => {
    const q1 = mkCard('c-q1', {
      kind: 'question',
      blocking: true,
      title: 'Confirm',
      payload: { askSeq: 2, askRequestId: 'ask-1', questions: ask.questions },
    })
    const q2 = mkCard('c-q2', {
      kind: 'question',
      blocking: true,
      title: 'Confirm',
      payload: { askSeq: 5, askRequestId: 'ask-2', questions: ask.questions },
    })
    const run = mkRun('run-dup-q', [q1, q2], { 'c-q1': questionUi, 'c-q2': questionUi })
    const model = buildDockModel(run)
    expect(model.tabs.map((t) => t.label)).toEqual(['Question · Confirm 1', 'Question · Confirm 2'])

    const hook = renderHook(() => useCardDockState(run, 'thread', true))
    expect(hook.result.current.panelTab).toBeUndefined()
    act(() => openDockQuestion('run-dup-q', run, undefined, { ...ask, id: 'ask-2', askSeq: 5 }))
    expect(hook.result.current.panelTab?.id).toBe('c-q2')
  })

  it('adds a standalone Question tab for an uncovered pending ask', () => {
    const run = mkRun('run-standalone', [])
    const model = buildDockModel(run, { ask })
    expect(model.totalItemCount).toBe(1)
    expect(model.blockingCount).toBe(1)
    expect(model.tabs).toHaveLength(1)
    expect(model.tabs[0]).toMatchObject({ id: standaloneAskTabId(ask), label: 'Question', blocking: true, isQuestion: true })
  })
})

describe('arrival and general D3 after-settle rules', () => {
  it('opens first blocking tab on desktop and drawer, and folds to strip on phone thread', () => {
    const op = mkCard('c-op', { kind: 'start_task', authority: 'operator', title: 'Start' })
    const mBlk = mkCard('c-mblk', { blocking: true, title: 'Confirm rollout' })
    const model = buildDockModel(mkRun('run-arr', [op, mBlk], { 'c-op': startUi, 'c-mblk': checklistUi }))
    expect(arrivalTabId(model.tabs, 'thread', false)).toBe(TODO_TAB_ID)
    expect(arrivalTabId(model.tabs, 'thread', true)).toBeNull()
    expect(arrivalTabId(model.tabs, 'drawer', true)).toBe('c-op')
    expect(arrivalTabId(model.tabs, 'drawer', false)).toBe('c-op')
  })

  it('advances across blocking tabs, keeps grouped tabs with remaining non-blocking items open, and folds when a tab closes with no blocking left', () => {
    const q1 = mkCard('c-q1', { kind: 'question', blocking: true, title: 'Question 1' })
    const q2 = mkCard('c-q2', { kind: 'question', blocking: true, title: 'Question 2' })
    const s1 = mkCard('c-s1', { kind: 'start_task', authority: 'operator', title: 'Start 1' })
    const m1 = mkCard('c-m1', { title: 'Check A' })
    const m2 = mkCard('c-m2', { title: 'Check B' })
    const run = mkRun('run-d3', [q1, q2, s1, m1, m2], {
      'c-q1': { ...questionUi, view: undefined },
      'c-q2': { ...questionUi, view: undefined },
      'c-s1': startUi,
      'c-m1': checklistUi,
      'c-m2': checklistUi,
    })
    const initial = buildDockModel(run).tabs

    // Submit blocking Q1 -> opens blocking Q2.
    const afterQ1 = remainingTabsWithoutCard(initial, 'c-q1')
    expect(nextTabAfterSettle(afterQ1, 'c-q1')).toBe('c-q2')

    // Submit blocking Q2 -> no blocking left, tab closed -> folds to strip.
    const afterQ2 = remainingTabsWithoutCard(afterQ1, 'c-q2')
    expect(nextTabAfterSettle(afterQ2, 'c-q2')).toBeNull()

    // User opens To do (2 non-blocking items), submits item 1 -> To do still exists -> stays open.
    const afterM1 = remainingTabsWithoutCard(afterQ2, 'c-m1')
    expect(nextTabAfterSettle(afterM1, TODO_TAB_ID)).toBe(TODO_TAB_ID)

    // Submit item 2 (last To do item) -> To do closes, no blocking left -> folds to strip.
    const afterM2 = remainingTabsWithoutCard(afterM1, 'c-m2')
    expect(nextTabAfterSettle(afterM2, TODO_TAB_ID)).toBeNull()

    // Submit non-blocking Start 1 -> closes tab, no blocking left -> folds to strip.
    const afterS1 = remainingTabsWithoutCard(afterM2, 'c-s1')
    expect(nextTabAfterSettle(afterS1, 'c-s1')).toBeNull()
  })

  it('switches from a grouped tab to another blocking tab when the grouped tab loses its last blocking item', () => {
    const q = mkCard('c-q', { kind: 'question', blocking: true, title: 'Question' })
    const mBlk = mkCard('c-mblk', { blocking: true, title: 'Required manual' })
    const mOpt = mkCard('c-mopt', { title: 'Optional manual' })
    const model = buildDockModel(mkRun('run-switch', [q, mBlk, mOpt], { 'c-mblk': checklistUi, 'c-mopt': checklistUi }))

    // Submitting mBlk leaves To do non-blocking while Question is still blocking -> switches to Question.
    const afterMBlk = remainingTabsWithoutCard(model.tabs, 'c-mblk')
    expect(nextTabAfterSettle(afterMBlk, TODO_TAB_ID)).toBe('c-q')
  })
})

describe('After the user settles the open card (nextTabAfterOwnSettle)', () => {
  const s1 = mkCard('c-s1', { kind: 'start_task', authority: 'operator', title: 'Start 1' })
  const s2 = mkCard('c-s2', { kind: 'start_task', authority: 'operator', title: 'Start 2' })
  const s3 = mkCard('c-s3', { kind: 'start_task', authority: 'operator', title: 'Start 3' })
  const tabs = buildDockModel(mkRun('run-own', [s1, s2, s3], { 'c-s1': startUi, 'c-s2': startUi, 'c-s3': startUi })).tabs

  it('opens the next tab in strip order, and the first tab after the last one', () => {
    expect(nextTabAfterOwnSettle(tabs, 'c-s1', 'c-s1')).toBe('c-s2')
    expect(nextTabAfterOwnSettle(tabs, 'c-s2', 'c-s2')).toBe('c-s3')
    expect(nextTabAfterOwnSettle(tabs, 'c-s3', 'c-s3')).toBe('c-s1')
  })

  it('folds after the last card, and opens nothing when the settled card was not the open one', () => {
    expect(nextTabAfterOwnSettle([tabs[0]!], 'c-s1', 'c-s1')).toBeNull()
    expect(nextTabAfterOwnSettle(tabs, 'c-s1', null)).toBeNull()
    expect(nextTabAfterOwnSettle(tabs, 'c-s1', 'c-s2')).toBe('c-s2')
  })

  it('opens the next card through the hook on submit, and keeps a closed-elsewhere card folded', () => {
    const run = mkRun('run-own-hook', [s1, s2, s3], { 'c-s1': startUi, 'c-s2': startUi, 'c-s3': startUi })
    const hook = renderHook(({ cards }) => useCardDockState(mkRun('run-own-hook', cards, run.cardUis), 'thread', false), {
      initialProps: { cards: [s1, s2, s3] },
    })
    expect(hook.result.current.activeTab?.id).toBe('c-s1')

    // The user submits Start 1 -> Start 2 opens, before and after the run refetch drops the card.
    act(() => hook.result.current.settleCard('c-s1'))
    expect(hook.result.current.activeTab?.id).toBe('c-s2')
    hook.rerender({ cards: [s2, s3] })
    expect(hook.result.current.activeTab?.id).toBe('c-s2')

    // Start 2 closes without the user (the agent cleared it) -> no card opens on its own.
    hook.rerender({ cards: [s3] })
    expect(hook.result.current.activeTab).toBeUndefined()
  })

  it('opens the next card when the run refresh removes the settled card before settleCard runs', () => {
    const uis = { 'c-s1': startUi, 'c-s2': startUi, 'c-s3': startUi }
    const hook = renderHook(({ cards }) => useCardDockState(mkRun('run-own-late', cards, uis), 'thread', false), {
      initialProps: { cards: [s1, s2, s3] },
    })
    act(() => hook.result.current.clickTab(hook.result.current.model.tabs[1]!))
    expect(hook.result.current.activeTab?.id).toBe('c-s2')

    // The refreshed run arrives first: the dock folds, as for a card that closed without the user.
    hook.rerender({ cards: [s1, s3] })
    expect(hook.result.current.activeTab).toBeUndefined()

    // Another refresh while the dock is folded keeps the record of the closed tab.
    const s4 = mkCard('c-s4', { kind: 'start_task', authority: 'operator', title: 'Start 4' })
    hook.rerender({ cards: [s1, s3, s4] })
    expect(hook.result.current.activeTab).toBeUndefined()

    // A settle of another card changes nothing; the settle of the closed card opens the next tab.
    act(() => hook.result.current.settleCard('c-s9'))
    expect(hook.result.current.activeTab).toBeUndefined()
    act(() => hook.result.current.settleCard('c-s2'))
    expect(hook.result.current.activeTab?.id).toBe('c-s3')
  })

  it('opens the first tab after the user settles the last item of the open To do tab', () => {
    const m1 = mkCard('c-m1', { title: 'Manual item' })
    const todoTabs = buildDockModel(mkRun('run-own-todo', [s1, m1], { 'c-s1': startUi, 'c-m1': checklistUi })).tabs
    expect(todoTabs.map((tab) => tab.id)).toEqual(['c-s1', TODO_TAB_ID])
    expect(nextTabAfterOwnSettle(todoTabs, 'c-m1', TODO_TAB_ID)).toBe('c-s1')
  })

  it('opens the next card on a phone thread after the user settles the open one', () => {
    const uis = { 'c-s1': startUi, 'c-s2': startUi }
    const hook = renderHook(() => useCardDockState(mkRun('run-own-phone', [s1, s2], uis), 'thread', true))
    expect(hook.result.current.activeTab).toBeUndefined()
    act(() => hook.result.current.clickTab(hook.result.current.model.tabs[0]!))
    act(() => hook.result.current.settleCard('c-s1'))
    expect(hook.result.current.activeTab?.id).toBe('c-s2')
  })

  it('keeps the dock folded when the user folded it before a late settle', () => {
    const uis = { 'c-s1': startUi, 'c-s2': startUi }
    const hook = renderHook(({ cards }) => useCardDockState(mkRun('run-own-folded', cards, uis), 'thread', false), {
      initialProps: { cards: [s1, s2] },
    })
    act(() => hook.result.current.clickTab(hook.result.current.activeTab!))
    hook.rerender({ cards: [s2] })
    act(() => hook.result.current.settleCard('c-s1'))
    expect(hook.result.current.activeTab).toBeUndefined()
  })
})

describe('State restore cases (useCardDockState)', () => {
  it('1) First arrival, 2) Session remount (open or folded), and 6) page reload', () => {
    const c1 = mkCard('c-1', { kind: 'start_task', authority: 'operator', title: 'Start' })
    const c2 = mkCard('c-2', { title: 'Manual' })
    const run = mkRun('run-remount', [c1, c2], { 'c-1': startUi, 'c-2': checklistUi })

    // Desktop arrival opens first card (c-1).
    const first = renderHook(() => useCardDockState(run, 'thread', false))
    expect(first.result.current.activeTab?.id).toBe('c-1')

    // User switches to To do, then Session remounts (even with an empty-tabs history-reload tick).
    act(() => first.result.current.clickTab(first.result.current.model.tabs[1]!))
    expect(first.result.current.activeTab?.id).toBe(TODO_TAB_ID)
    first.unmount()

    const reloading = renderHook(({ cards }) => useCardDockState(mkRun('run-remount', cards, run.cardUis), 'thread', false), {
      initialProps: { cards: [] as SupervisorCard[] },
    })
    reloading.rerender({ cards: [c1, c2] })
    expect(reloading.result.current.activeTab?.id).toBe(TODO_TAB_ID)

    // User clicks active To do to fold -> survives remount.
    act(() => reloading.result.current.clickTab(reloading.result.current.activeTab!))
    expect(reloading.result.current.activeTab).toBeUndefined()
    reloading.unmount()

    const afterFoldRemount = renderHook(() => useCardDockState(run, 'thread', false))
    expect(afterFoldRemount.result.current.activeTab).toBeUndefined()
    afterFoldRemount.unmount()

    // Page reload clears page-life memory -> back to arrival rule.
    resetCardDockMemoryForTests()
    const reloaded = renderHook(() => useCardDockState(run, 'thread', false))
    expect(reloaded.result.current.activeTab?.id).toBe('c-1')
  })

  it('3) Switching between two tasks keeps each task\'s recorded card separate', () => {
    const a1 = mkCard('a-1', { kind: 'start_task', authority: 'operator', title: 'A start' })
    const a2 = mkCard('a-2', { title: 'A manual' })
    const b1 = mkCard('b-1', { kind: 'start_task', authority: 'operator', title: 'B start' })
    const b2 = mkCard('b-2', { title: 'B manual' })
    const runA = mkRun('run-a', [a1, a2], { 'a-1': startUi, 'a-2': checklistUi })
    const runB = mkRun('run-b', [b1, b2], { 'b-1': startUi, 'b-2': checklistUi })

    const hook = renderHook(({ run }) => useCardDockState(run, 'thread', false), { initialProps: { run: runA } })
    act(() => hook.result.current.clickTab(hook.result.current.model.tabs[1]!))
    expect(hook.result.current.activeTab?.id).toBe(TODO_TAB_ID)

    hook.rerender({ run: runB })
    expect(hook.result.current.activeTab?.id).toBe('b-1')

    hook.rerender({ run: runA })
    expect(hook.result.current.activeTab?.id).toBe(TODO_TAB_ID)
  })

  it('4) Recorded card closed externally opens next blocking card, else folds to strip', () => {
    const b1 = mkCard('b-1', { blocking: true, kind: 'start_task', authority: 'operator', title: 'Blocking 1' })
    const b2 = mkCard('b-2', { blocking: true, kind: 'start_task', authority: 'operator', title: 'Blocking 2' })
    const opt = mkCard('o-1', { title: 'Optional' })
    const uis = { 'b-1': startUi, 'b-2': startUi, 'o-1': checklistUi }

    const hook = renderHook(({ cards }) => useCardDockState(mkRun('run-ext', cards, uis), 'thread', false), {
      initialProps: { cards: [b1, b2, opt] },
    })
    expect(hook.result.current.activeTab?.id).toBe('b-1')

    // b-1 closed externally -> b-2 (blocking) opens.
    hook.rerender({ cards: [b2, opt] })
    expect(hook.result.current.activeTab?.id).toBe('b-2')

    // b-2 closed externally -> no blocking left -> folds to strip.
    hook.rerender({ cards: [opt] })
    expect(hook.result.current.activeTab).toBeUndefined()
  })

  it('opens the linked checklist on a phone, then follows the selection even before the URL update lands', () => {
    const first = mkCard('first', { blocking: true })
    const manual = mkCard('last')
    const run = mkRun('linked', [first, manual], { last: checklistUi })
    const clear = vi.fn()
    const hook = renderHook(({ cardId, key }) =>
      useCardDockState(run, 'thread', true, { needsYou: { key, cardId, clear } }),
    { initialProps: { cardId: 'last', key: 'one' } })
    expect(hook.result.current.activeTab?.kind).toBe('todo')
    expect(clear).not.toHaveBeenCalled()
    act(() => hook.result.current.clickTab(hook.result.current.model.tabs[0]!))
    expect(hook.result.current.activeTab?.id).toBe('first')
    expect(clear).toHaveBeenCalled()
    hook.rerender({ cardId: 'last', key: 'two' })
    expect(hook.result.current.activeTab?.kind).toBe('todo')
    hook.rerender({ cardId: 'closed', key: 'three' })
    expect(hook.result.current.activeTab?.id).toBe('first')
  })

  it('a linked item closed elsewhere folds to the strip even after the stale parameter is removed', () => {
    const cards = [mkCard('first'), mkCard('second')]
    const clear = vi.fn()
    const hook = renderHook(({ items, cardId }: { items: SupervisorCard[]; cardId: string | null }) =>
      useCardDockState(mkRun('external', items), 'thread', false, {
        needsYou: { key: cardId ?? 'clean', cardId, clear },
      }), { initialProps: { items: cards, cardId: 'second' as string | null } })
    expect(hook.result.current.activeTab?.id).toBe('second')
    hook.rerender({ items: cards.slice(0, 1), cardId: 'second' })
    expect(clear).toHaveBeenCalled()
    hook.rerender({ items: cards.slice(0, 1), cardId: null })
    expect(hook.result.current.activeTab).toBeUndefined()
  })

  it('restores a separate selection for each task when switching between Needs you tabs', () => {
    const hook = renderHook((id: string) =>
      useCardDockState(mkRun(id, [mkCard(`${id}-1`), mkCard(`${id}-2`)]), 'thread', true, {
        needsYou: { key: id, cardId: null, clear: vi.fn() },
      }), { initialProps: 'a' })
    expect(hook.result.current.activeTab?.id).toBe('a-1')
    act(() => hook.result.current.clickTab(hook.result.current.model.tabs[1]!))
    hook.rerender('b')
    expect(hook.result.current.activeTab?.id).toBe('b-1')
    hook.rerender('a')
    expect(hook.result.current.activeTab?.id).toBe('a-2')
  })

  it('5) Beside Needs you: every tab focuses the pane without opening a dock panel', () => {
    const q = mkCard('q-1', { kind: 'question', blocking: true, title: 'Target', payload: { askRequestId: ask.id } })
    const op = mkCard('op-1', { kind: 'start_task', authority: 'operator', title: 'Start' })
    const run = mkRun('run-beside', [q, op], { 'q-1': questionUi, 'op-1': startUi })
    const onFocusNeedsYou = vi.fn()

    const hook = renderHook(() =>
      useCardDockState(run, 'thread', false, { ask, besideNeedsYou: true, onFocusNeedsYou }),
    )
    expect(hook.result.current.activeTab?.id).toBe('q-1')
    expect(hook.result.current.panelTab).toBeUndefined()

    // Clicking Question focuses the side-pane Question view instead of opening in the dock.
    act(() => hook.result.current.clickTab(hook.result.current.model.tabs[0]!))
    expect(onFocusNeedsYou).toHaveBeenCalledTimes(1)
    expect(hook.result.current.panelTab).toBeUndefined()

    // Start task also opens only in the pane.
    act(() => hook.result.current.clickTab(hook.result.current.model.tabs[1]!))
    expect(hook.result.current.activeTab?.id).toBe('op-1')
    expect(hook.result.current.panelTab).toBeUndefined()

    // Clicking Question again returns to strip-only and focuses Question view.
    act(() => hook.result.current.clickTab(hook.result.current.model.tabs[0]!))
    expect(onFocusNeedsYou).toHaveBeenCalledTimes(3)
    expect(hook.result.current.activeTab?.id).toBe('q-1')
    expect(hook.result.current.panelTab).toBeUndefined()
  })

  it('openDockQuestion synchronously opens a folded question tab on a phone', () => {
    const run = mkRun('run-phone-open', [])
    const hook = renderHook(() => useCardDockState(run, 'thread', true, { ask }))
    expect(hook.result.current.activeTab).toBeUndefined()

    act(() => openDockQuestion('run-phone-open', run, { ask }))
    expect(hook.result.current.activeTab?.id).toBe(standaloneAskTabId(ask))
    expect(hook.result.current.panelTab?.id).toBe(standaloneAskTabId(ask))
  })

  it('gives successive standalone asks distinct tab IDs across an intervening resolved state', () => {
    const ask1: ThreadAsk = { ...ask, id: 'ask-seq-1', askSeq: 1 }
    const ask2: ThreadAsk = { ...ask, id: 'ask-seq-2', askSeq: 2 }
    expect(standaloneAskTabId(ask1)).not.toBe(standaloneAskTabId(ask2))

    // Desktop: folding ask1 then answering it does not leave ask2 folded on arrival.
    const deskRun = mkRun('run-standalone-desk', [])
    const desk = renderHook(
      ({ currentAsk }: { currentAsk: ThreadAsk | undefined }) =>
        useCardDockState(deskRun, 'thread', false, currentAsk ? { ask: currentAsk } : undefined),
      { initialProps: { currentAsk: ask1 as ThreadAsk | undefined } },
    )
    expect(desk.result.current.activeTab?.id).toBe(standaloneAskTabId(ask1))
    act(() => desk.result.current.clickTab(desk.result.current.activeTab!))
    expect(desk.result.current.activeTab).toBeUndefined()
    desk.rerender({ currentAsk: undefined })
    expect(desk.result.current.activeTab).toBeUndefined()
    desk.rerender({ currentAsk: ask2 })
    expect(desk.result.current.activeTab?.id).toBe(standaloneAskTabId(ask2))

    // Phone: opening ask1 then answering it does not cause ask2 to arrive open.
    const phoneRun = mkRun('run-standalone-phone', [])
    const phone = renderHook(
      ({ currentAsk }: { currentAsk: ThreadAsk | undefined }) =>
        useCardDockState(phoneRun, 'thread', true, currentAsk ? { ask: currentAsk } : undefined),
      { initialProps: { currentAsk: ask1 as ThreadAsk | undefined } },
    )
    expect(phone.result.current.activeTab).toBeUndefined()
    act(() => phone.result.current.clickTab(phone.result.current.model.tabs[0]!))
    expect(phone.result.current.activeTab?.id).toBe(standaloneAskTabId(ask1))
    phone.rerender({ currentAsk: undefined })
    phone.rerender({ currentAsk: ask2 })
    expect(phone.result.current.activeTab).toBeUndefined()
  })

  it('folds a brand-new question arriving on a phone after an earlier question closed', () => {
    const q1 = mkCard('q-phone-1', { kind: 'question', blocking: true, title: 'Q1' })
    const q2 = mkCard('q-phone-2', { kind: 'question', blocking: true, title: 'Q2' })
    const hook = renderHook(
      ({ cards }) => useCardDockState(mkRun('run-phone-next', cards), 'thread', true),
      { initialProps: { cards: [q1] } },
    )
    expect(hook.result.current.activeTab).toBeUndefined()
    act(() => hook.result.current.clickTab(hook.result.current.model.tabs[0]!))
    expect(hook.result.current.activeTab?.id).toBe('q-phone-1')

    // Previous question closes externally and a fresh one arrives -> phone arrival rule folds it.
    hook.rerender({ cards: [q2] })
    expect(hook.result.current.activeTab).toBeUndefined()
  })

  it('folds unrelated manual cards arriving on a phone after earlier To do items cleared, while preserving same-card loading gaps', () => {
    const m1 = mkCard('m-phone-1', { title: 'First check' })
    const m2 = mkCard('m-phone-2', { title: 'Unrelated check' })
    const hook = renderHook(
      ({ cards }) =>
        useCardDockState(
          mkRun('run-phone-todo', cards, Object.fromEntries(cards.map((c) => [c.id, checklistUi]))),
          'thread',
          true,
        ),
      { initialProps: { cards: [m1] } },
    )
    act(() => hook.result.current.clickTab(hook.result.current.model.tabs[0]!))
    expect(hook.result.current.activeTab?.id).toBe(TODO_TAB_ID)

    // Temporary loading gap with the same card returning restores the open To do panel.
    hook.rerender({ cards: [] })
    hook.rerender({ cards: [m1] })
    expect(hook.result.current.activeTab?.id).toBe(TODO_TAB_ID)

    // M1 clears and unrelated M2 arrives -> phone arrival rule folds it to strip only.
    hook.rerender({ cards: [] })
    hook.rerender({ cards: [m2] })
    expect(hook.result.current.activeTab).toBeUndefined()
  })

  it('ignores a deferred settleCard from an earlier run after navigating to another run', () => {
    const a1 = mkCard('a-1', { blocking: true, title: 'Run A blocker' })
    const b1 = mkCard('b-1', { blocking: true, title: 'Run B blocker' })
    const runA = mkRun('run-nav-a', [a1], { 'a-1': checklistUi })
    const runB = mkRun('run-nav-b', [b1], { 'b-1': checklistUi })
    const hook = renderHook(
      ({ run }) => useCardDockState(run, 'thread', false),
      { initialProps: { run: runA } },
    )
    const staleSettleRunA = hook.result.current.settleCard

    // Navigate to Run B and fold Run B's dock to the strip.
    hook.rerender({ run: runB })
    act(() => hook.result.current.clickTab(hook.result.current.activeTab!))
    expect(hook.result.current.activeTab).toBeUndefined()

    // Run A's deferred settle callback resolves after navigation -> must NOT open Run B's blocker.
    act(() => staleSettleRunA('a-1'))
    expect(hook.result.current.activeTab).toBeUndefined()
  })

  it('keeps an open phone standalone ask open when the matching question card UUID arrives', () => {
    const qCard = mkCard('q-uuid-1', {
      kind: 'question',
      blocking: true,
      title: 'Target',
      payload: { askRequestId: ask.id, askSeq: ask.askSeq, questions: ask.questions },
    })
    const hook = renderHook(
      ({ cards, cardUis }: { cards: SupervisorCard[]; cardUis: Record<string, CardUiDescriptor> }) =>
        useCardDockState(mkRun('run-phone-upgrade', cards, cardUis), 'thread', true, { ask }),
      { initialProps: { cards: [] as SupervisorCard[], cardUis: {} as Record<string, CardUiDescriptor> } },
    )
    expect(hook.result.current.activeTab).toBeUndefined()
    act(() => hook.result.current.clickTab(hook.result.current.model.tabs[0]!))
    expect(hook.result.current.activeTab?.id).toBe(standaloneAskTabId(ask))

    // Run detail refresh adds the covering question card UUID -> same ask stays open.
    hook.rerender({ cards: [qCard], cardUis: { 'q-uuid-1': questionUi } })
    expect(hook.result.current.activeTab?.id).toBe('q-uuid-1')
  })

  it('advances from active To do to another blocking tab when external settlement clears To do’s last blocker', () => {
    const qCard = mkCard('q-ext-1', { kind: 'question', blocking: true, title: 'Target' })
    const mBlk = mkCard('m-ext-blk', { blocking: true, title: 'Confirm rollout' })
    const mOpt = mkCard('m-ext-opt', { blocking: false, title: 'Post release note' })
    const uis = { 'q-ext-1': questionUi, 'm-ext-blk': checklistUi, 'm-ext-opt': checklistUi }
    const hook = renderHook(
      ({ cards }) => useCardDockState(mkRun('run-ext-todo', cards, uis), 'thread', false),
      { initialProps: { cards: [qCard, mBlk, mOpt] } },
    )
    // Open blocking To do tab.
    act(() => hook.result.current.clickTab(hook.result.current.model.tabs.find((t) => t.id === TODO_TAB_ID)!))
    expect(hook.result.current.activeTab?.id).toBe(TODO_TAB_ID)

    // Another client settles mBlk, leaving mOpt in To do while qCard still blocks -> D3 opens qCard.
    hook.rerender({ cards: [qCard, mOpt] })
    expect(hook.result.current.activeTab?.id).toBe('q-ext-1')

    // Phone: replacing all To do items while a known blocking Question remains still advances to Question per D3.
    const mNew = mkCard('m-ext-new', { blocking: false, title: 'Brand new optional item' })
    const phoneHook = renderHook(
      ({ cards }) =>
        useCardDockState(
          mkRun('run-ext-phone-todo', cards, { ...uis, 'm-ext-new': checklistUi }),
          'thread',
          true,
        ),
      { initialProps: { cards: [qCard, mBlk] } },
    )
    act(() => phoneHook.result.current.clickTab(phoneHook.result.current.model.tabs.find((t) => t.id === TODO_TAB_ID)!))
    expect(phoneHook.result.current.activeTab?.id).toBe(TODO_TAB_ID)
    phoneHook.rerender({ cards: [qCard, mNew] })
    expect(phoneHook.result.current.activeTab?.id).toBe('q-ext-1')
  })
})
