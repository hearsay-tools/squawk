import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import type { ApiRun, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import { isOpenCardPhase } from '@open-mercato/cezar-api-client/contract/cards'
import {
  cardViewFor,
  hasCardCoveringHostAsk,
  matchesQuestionCardAsk,
  questionView,
  resolveCardFields,
  type CardViewDefinition,
  type CardViewHost,
} from '@/components/card-views'
import { initialCardValues } from '@/lib/supervisor-cards'
import type { ThreadAsk } from '@/routes/task-thread/thread-state'

/**
 * Pure tab model and page-life open-card memory for the Supervisor Card dock
 * (`.ai/specs/2026-12-09-supervisor-card-views.md` §3, Recorded Decisions D1, D3–D5).
 *
 * All dock ordering, arrival, folding, and after-settle transitions operate strictly on `DockTab`
 * entries (`blocking` flag and tab presence) — never on `card.kind` — so every card kind and
 * future grouped view follows one consistent rule.
 */

export type DockSurface = 'thread' | 'drawer'

export const TODO_TAB_ID = '__todo__' as const
export const STANDALONE_ASK_TAB_PREFIX = '__standalone_ask__:' as const

/** Distinct tab identity for a standalone pending ask so successive asks are never conflated in dock memory. */
export function standaloneAskTabId(ask: Pick<ThreadAsk, 'id' | 'askSeq'>): string {
  const suffix = ask.askSeq !== undefined ? `${ask.id}:${ask.askSeq}` : ask.id
  return `${STANDALONE_ASK_TAB_PREFIX}${suffix}`
}

export const TAB_LABEL_MAX_CHARS = 24
const DISAMBIGUATED_TITLE_MAX_CHARS = 20
const MAX_DOCK_MEMORY = 64

export interface TodoCardEntry {
  card: SupervisorCard
  ui: CardUiDescriptor | undefined
  view: CardViewDefinition<unknown>
  viewProps: unknown
}

export interface DockCardTab {
  kind: 'card'
  id: string
  card: SupervisorCard
  ui: CardUiDescriptor | undefined
  view: CardViewDefinition<unknown>
  viewProps: unknown
  label: string
  blocking: boolean
  isQuestion: boolean
  /** Stable ask identity shared with a standalone ask tab covering the same pending ask. */
  askIdentity?: string | undefined
}

export interface DockStandaloneAskTab {
  kind: 'standalone-ask'
  id: string
  ask: ThreadAsk
  label: string
  blocking: true
  isQuestion: true
  askIdentity: string
}

export interface DockTodoTab {
  kind: 'todo'
  id: typeof TODO_TAB_ID
  cards: readonly TodoCardEntry[]
  label: 'To do'
  count: number
  blocking: boolean
  isQuestion: false
  askIdentity?: undefined
}

export type DockTab = DockCardTab | DockStandaloneAskTab | DockTodoTab

export interface DockModel {
  tabs: readonly DockTab[]
  totalItemCount: number
  blockingCount: number
}

interface DockMemoryEntry {
  activeTabId: string | null
  knownTabIds: readonly string[]
  knownItemIds?: readonly string[]
  activeWasBlocking?: boolean
  activeAskIdentity?: string | undefined
  /** The open tab that left the run and folded the dock, kept until the tabs or the open tab change. */
  closedActive?: ClosedActiveTab | undefined
}

/** What `settleCard` needs when the run refresh removed the settled card before it ran. */
interface ClosedActiveTab {
  tabId: string
  /** Strip order while the tab was open. */
  order: readonly string[]
  /** The items that left the run with the tab. */
  itemIds: readonly string[]
}

function itemIdsOfTab(tab: DockTab): string[] {
  return tab.kind === 'todo' ? tab.cards.map((entry) => entry.card.id) : [tab.id]
}

function itemIdsOfTabs(tabs: readonly DockTab[]): string[] {
  const ids: string[] = []
  for (const tab of tabs) ids.push(...itemIdsOfTab(tab))
  return ids
}

function buildMemoryEntry(tabs: readonly DockTab[], activeTabId: string | null): DockMemoryEntry {
  const active = activeTabId ? tabs.find((tab) => tab.id === activeTabId) : undefined
  return {
    activeTabId,
    knownTabIds: tabs.map((tab) => tab.id),
    knownItemIds: itemIdsOfTabs(tabs),
    activeWasBlocking: active?.blocking ?? false,
    activeAskIdentity: active?.askIdentity,
  }
}

function sameMemoryEntry(a: DockMemoryEntry | undefined, b: DockMemoryEntry): boolean {
  return (
    a !== undefined
    && a.activeTabId === b.activeTabId
    && a.activeWasBlocking === b.activeWasBlocking
    && a.activeAskIdentity === b.activeAskIdentity
    && sameIds(a.knownTabIds, b.knownTabIds)
    && a.knownItemIds !== undefined
    && b.knownItemIds !== undefined
    && sameIds(a.knownItemIds, b.knownItemIds)
  )
}

/** The open tab of `previous` when it is no longer in `tabs`. */
function closedActiveOf(previous: DockMemoryEntry | undefined, tabs: readonly DockTab[]): ClosedActiveTab | undefined {
  const tabId = previous?.activeTabId
  if (!previous || !tabId || tabs.some((tab) => tab.id === tabId)) return undefined
  const present = new Set(itemIdsOfTabs(tabs))
  return {
    tabId,
    order: previous.knownTabIds,
    itemIds: (previous.knownItemIds ?? []).filter((id) => !present.has(id)),
  }
}

/**
 * The tab to open when the user settled `cardId` and the run refresh removed it first, so the
 * dock already folded: the tab after the closed one in its old strip order, else the first tab.
 * `undefined` leaves the dock as it is.
 */
function tabAfterClosedActive(
  closed: ClosedActiveTab | undefined,
  tabs: readonly DockTab[],
  cardId: string,
): string | undefined {
  if (!closed?.itemIds.includes(cardId)) return undefined
  const present = new Set(tabs.map((tab) => tab.id))
  const following = closed.order.slice(closed.order.indexOf(closed.tabId) + 1).find((id) => present.has(id))
  return following ?? tabs[0]?.id
}

const dockMemory = new Map<string, DockMemoryEntry>()
const listeners = new Set<() => void>()
let memoryVersion = 0

function notifyMemoryListeners(): void {
  memoryVersion += 1
  for (const listener of listeners) listener()
}

function subscribeDockMemory(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getDockMemorySnapshot(): number {
  return memoryVersion
}

function memoryKeyOf(runId: string, surface: DockSurface): string {
  return surface === 'drawer' ? `drawer:${runId}` : runId
}

function writeDockMemory(key: string, entry: DockMemoryEntry): void {
  dockMemory.delete(key)
  dockMemory.set(key, entry)
  const oldest = dockMemory.keys().next().value
  if (dockMemory.size > MAX_DOCK_MEMORY && oldest !== undefined) dockMemory.delete(oldest)
  notifyMemoryListeners()
}

function clearDockMemoryKey(key: string): void {
  if (!dockMemory.has(key)) return
  dockMemory.delete(key)
  notifyMemoryListeners()
}

/** Test-only helper to clear page-life dock memory between isolated unit tests. */
export function resetCardDockMemoryForTests(): void {
  dockMemory.clear()
  notifyMemoryListeners()
}

/** Trim and cut a tab label to `maxChars` characters, appending `…` when truncated. */
export function truncateDockLabel(text: string, maxChars: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return trimmed
  if (maxChars <= 1) return '…'
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`
}

function baseCardTabLabel(card: SupervisorCard, ui: CardUiDescriptor | undefined, view: CardViewDefinition): string {
  const named = view.cardName?.(card, initialCardValues(resolveCardFields(card, ui))).trim()
  if (named) return truncateDockLabel(named, TAB_LABEL_MAX_CHARS)
  const explicit = ui?.tabLabel?.trim()
  if (explicit) return truncateDockLabel(explicit, TAB_LABEL_MAX_CHARS)
  return truncateDockLabel(card.title.trim() || 'Action', TAB_LABEL_MAX_CHARS)
}

function disambiguateTabLabels(tabs: readonly (DockCardTab | DockStandaloneAskTab)[]): (DockCardTab | DockStandaloneAskTab)[] {
  const counts = new Map<string, number>()
  for (const tab of tabs) {
    counts.set(tab.label, (counts.get(tab.label) ?? 0) + 1)
  }
  const titled = tabs.map((tab) => {
    if (tab.kind !== 'card' || (counts.get(tab.label) ?? 0) <= 1) return tab
    const shortTitle = truncateDockLabel(tab.card.title, DISAMBIGUATED_TITLE_MAX_CHARS)
    if (!shortTitle || shortTitle.toLowerCase() === tab.label.toLowerCase()) return tab
    return { ...tab, label: `${tab.label} · ${shortTitle}` }
  })
  const finalCounts = new Map<string, number>()
  for (const tab of titled) finalCounts.set(tab.label, (finalCounts.get(tab.label) ?? 0) + 1)
  const seen = new Map<string, number>()
  return titled.map((tab) => {
    if ((finalCounts.get(tab.label) ?? 0) <= 1) return tab
    const index = (seen.get(tab.label) ?? 0) + 1
    seen.set(tab.label, index)
    return { ...tab, label: `${tab.label} ${index}` }
  })
}

/**
 * Build the ordered strip tabs and counts for `run`:
 * 1. Blocking cards outside the `todo` group (plus standalone pending ask, if uncovered)
 * 2. Non-blocking `operator` cards outside the `todo` group
 * 3. Other non-blocking cards outside the `todo` group
 * 4. One **To do** tab for all `view.group === 'todo'` cards (blocking items sorted first)
 */
export function buildDockModel(
  run: Pick<ApiRun, 'cards' | 'cardUis'>,
  host?: CardViewHost | undefined,
): DockModel {
  const blockingTabs: (DockCardTab | DockStandaloneAskTab)[] = []
  const operatorTabs: DockCardTab[] = []
  const otherTabs: DockCardTab[] = []
  const todoEntries: TodoCardEntry[] = []

  let openCardsCount = 0
  let blockingCount = 0

  for (const card of run.cards ?? []) {
    if (!isOpenCardPhase(card.phase)) continue
    openCardsCount += 1
    if (card.blocking) blockingCount += 1

    const ui = run.cardUis?.[card.id]
    const { view, viewProps } = cardViewFor(card, ui, host)
    if (view.group === 'todo') {
      todoEntries.push({ card, ui, view, viewProps })
      continue
    }

    const askIdentity =
      view.id === questionView.id && host?.ask && hasCardCoveringHostAsk([card], host.ask)
        ? standaloneAskTabId(host.ask)
        : undefined
    const tab: DockCardTab = {
      kind: 'card',
      id: card.id,
      card,
      ui,
      view,
      viewProps,
      label: baseCardTabLabel(card, ui, view),
      blocking: card.blocking,
      isQuestion: view.id === questionView.id,
      askIdentity,
    }
    if (card.blocking) blockingTabs.push(tab)
    else if (card.authority === 'operator') operatorTabs.push(tab)
    else otherTabs.push(tab)
  }

  const standaloneAsk = host?.ask && !hasCardCoveringHostAsk(run.cards, host.ask) ? host.ask : undefined
  if (standaloneAsk) {
    const standaloneId = standaloneAskTabId(standaloneAsk)
    blockingCount += 1
    blockingTabs.push({
      kind: 'standalone-ask',
      id: standaloneId,
      ask: standaloneAsk,
      label: 'Question',
      blocking: true,
      isQuestion: true,
      askIdentity: standaloneId,
    })
  }

  const singleTabs = disambiguateTabLabels([...blockingTabs, ...operatorTabs, ...otherTabs])
  const tabs: DockTab[] = [...singleTabs]

  if (todoEntries.length > 0) {
    const orderedTodo = [
      ...todoEntries.filter((entry) => entry.card.blocking),
      ...todoEntries.filter((entry) => !entry.card.blocking),
    ]
    tabs.push({
      kind: 'todo',
      id: TODO_TAB_ID,
      cards: orderedTodo,
      label: 'To do',
      count: orderedTodo.length,
      blocking: orderedTodo.some((entry) => entry.card.blocking),
      isQuestion: false,
    })
  }

  return {
    tabs,
    totalItemCount: openCardsCount + (standaloneAsk ? 1 : 0),
    blockingCount,
  }
}

/** Arrival rule: first tab in Activity drawer; strip only on phone thread; first blocking tab (else first) on desktop thread. */
export function arrivalTabId(
  tabs: readonly DockTab[],
  surface: DockSurface,
  compact: boolean,
): string | null {
  if (tabs.length === 0) return null
  if (surface === 'drawer') return tabs[0]!.id
  if (compact) return null
  return (tabs.find((tab) => tab.blocking) ?? tabs[0])?.id ?? null
}

/**
 * General card-type-agnostic after-settle rule (Recorded Decision D3):
 * 1. If the active tab still exists and still holds a blocking card, keep it open.
 * 2. Else if any tab holds a blocking card, open the first blocking tab in strip order.
 * 3. Else if the active tab still exists (a grouped tab with remaining items), keep it open.
 * 4. Else fold to the strip (`null`). `nextTabAfterOwnSettle` opens the next tab instead when the
 *    user settled the open card.
 */
export function nextTabAfterSettle(
  remainingTabs: readonly DockTab[],
  currentTabId: string | null,
): string | null {
  if (remainingTabs.length === 0) return null
  const current = currentTabId ? remainingTabs.find((tab) => tab.id === currentTabId) : undefined
  if (current?.blocking) return current.id
  const nextBlocking = remainingTabs.find((tab) => tab.blocking)
  if (nextBlocking) return nextBlocking.id
  if (current) return current.id
  return null
}

/**
 * After-settle rule for a card the user submitted or dismissed in this dock (Recorded Decision D3,
 * rule 4): when the general rule would fold and the settled card's tab was the open one, open the
 * next remaining tab in strip order, or the first tab when the settled one was last. A card that
 * closes any other way keeps the general rule, so no card opens on its own.
 */
export function nextTabAfterOwnSettle(
  tabs: readonly DockTab[],
  cardId: string,
  currentTabId: string | null,
): string | null {
  const remaining = remainingTabsWithoutCard(tabs, cardId)
  const kept = nextTabAfterSettle(remaining, currentTabId)
  if (kept !== null || remaining.length === 0) return kept
  const settledIndex = tabs.findIndex((tab) => itemIdsOfTab(tab).includes(cardId))
  if (settledIndex < 0 || tabs[settledIndex]!.id !== currentTabId) return null
  const remainingIds = new Set(remaining.map((tab) => tab.id))
  const following = tabs.slice(settledIndex + 1).find((tab) => remainingIds.has(tab.id))
  return (following ?? remaining[0]!).id
}

/** Return the dock tab list with `cardId` removed (for synchronous post-submit/dismiss transition). */
export function remainingTabsWithoutCard(
  tabs: readonly DockTab[],
  cardId: string,
): DockTab[] {
  const remaining: DockTab[] = []
  for (const tab of tabs) {
    if (tab.kind === 'card') {
      if (tab.card.id !== cardId) remaining.push(tab)
      continue
    }
    if (tab.kind === 'todo') {
      const nextCards = tab.cards.filter((entry) => entry.card.id !== cardId)
      if (nextCards.length > 0) {
        remaining.push({
          ...tab,
          cards: nextCards,
          count: nextCards.length,
          blocking: nextCards.some((entry) => entry.card.blocking),
        })
      }
      continue
    }
    remaining.push(tab)
  }
  return remaining
}

function allTabItemsUnknown(tab: DockTab, knownItemIds: readonly string[] | undefined): boolean {
  if (knownItemIds === undefined) return false
  const known = new Set(knownItemIds)
  return itemIdsOfTab(tab).every((id) => !known.has(id))
}

function resolveOpenMemoryTab(
  tabs: readonly DockTab[],
  memory: DockMemoryEntry,
  phoneThread: boolean,
): string | null {
  const stillOpen = tabs.find((tab) => tab.id === memory.activeTabId)
  const replacedGroupOnPhone =
    stillOpen !== undefined && phoneThread && allTabItemsUnknown(stillOpen, memory.knownItemIds)
  if (stillOpen && !replacedGroupOnPhone) {
    if (memory.activeWasBlocking === true && !stillOpen.blocking) {
      return nextTabAfterSettle(tabs, stillOpen.id)
    }
    return stillOpen.id
  }
  if (memory.activeAskIdentity !== undefined) {
    const upgraded = tabs.find((tab) => tab.askIdentity === memory.activeAskIdentity)
    if (upgraded) return upgraded.id
  }
  if (phoneThread) {
    const known = new Set(memory.knownTabIds)
    const allFresh = tabs.every(
      (tab) => !known.has(tab.id) || (replacedGroupOnPhone && tab.id === stillOpen.id),
    )
    if (allFresh) return null
  }
  return nextTabAfterSettle(tabs, replacedGroupOnPhone ? null : memory.activeTabId)
}

/**
 * Resolve which tab should be active for `tabs` given stored page-life `memory`.
 * Preserves recorded open or folded state across remounts, applies D3 when the recorded tab
 * closed externally or lost its last blocker, carries open standalone asks onto arriving question
 * cards, and opens a brand-new blocking tab arriving on desktop/drawer.
 */
export function resolveDockActiveTabId(
  tabs: readonly DockTab[],
  memory: DockMemoryEntry | undefined,
  surface: DockSurface,
  compact: boolean,
): string | null {
  if (tabs.length === 0) return null
  if (memory === undefined) return arrivalTabId(tabs, surface, compact)

  const phoneThread = surface === 'thread' && compact
  if (memory.activeTabId === null) {
    if (phoneThread) return null
    const known = new Set(memory.knownTabIds)
    const freshBlocking = tabs.find((tab) => tab.blocking && !known.has(tab.id))
    return freshBlocking ? freshBlocking.id : null
  }
  return resolveOpenMemoryTab(tabs, memory, phoneThread)
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Synchronously open a question tab in the thread dock for `runId` (used by `Jump to latest`
 * and `Go to the question` so focus lands on the target question's answer controls immediately).
 */
export function openDockQuestion(
  runId: string,
  run: Pick<ApiRun, 'cards' | 'cardUis'>,
  host?: CardViewHost | undefined,
  targetAsk?: ThreadAsk | undefined,
): void {
  const model = buildDockModel(run, host)
  const matched = targetAsk
    ? model.tabs.find((tab) =>
        (tab.kind === 'card' && matchesQuestionCardAsk(tab.card, targetAsk))
        || (tab.kind === 'standalone-ask' && (tab.ask.id === targetAsk.id || (targetAsk.askSeq !== undefined && tab.ask.askSeq === targetAsk.askSeq))),
      )
    : undefined
  const questionTab = matched ?? model.tabs.find((tab) => tab.isQuestion)
  if (!questionTab) return
  const key = memoryKeyOf(runId, 'thread')
  flushSync(() => {
    writeDockMemory(key, buildMemoryEntry(model.tabs, questionTab.id))
  })
}

export interface CardDockState {
  model: DockModel
  /** Tab currently marked active in the strip (`null` when folded to the strip). */
  activeTab: DockTab | undefined
  /** Tab whose panel is currently rendered below the strip (`undefined` when folded or `besideNeedsYou` suppresses the panel). */
  panelTab: DockTab | undefined
  /** Click handler for a strip tab: toggles fold on active click, or redirects to side pane when `besideNeedsYou`. */
  clickTab: (tab: DockTab) => void
  /** Apply the D3 transition right after the user submits or dismisses `cardId`. */
  settleCard: (cardId: string) => void
}

/** A URL selects once on arrival. After that, live closes and user actions follow dock memory. */
function useSelectedTab(
  tabs: readonly DockTab[], key: string, surface: DockSurface, compact: boolean,
  link: CardViewHost['needsYou'],
): string | null {
  const arrived = useRef<{ run: string; entry: string } | undefined>(undefined)
  const cardId = link?.cardId
  const entering = link && (arrived.current?.run !== key || (cardId != null && arrived.current.entry !== link.key))
  const memory = dockMemory.get(key)
  const linked = cardId != null
    ? tabs.find(tab => tab.kind !== 'standalone-ask' && itemIdsOfTab(tab).includes(cardId))
    : undefined
  const remembered = resolveDockActiveTabId(tabs, memory, surface, compact && !link)
  const selected = entering && (link.cardId !== null || !remembered)
    ? linked?.id ?? arrivalTabId(tabs, surface, false)
    : remembered
  useEffect(() => {
    if (!tabs.length) return
    arrived.current = link ? { run: key, entry: link.key } : undefined
    if (link?.cardId != null && linked?.id !== selected) link.clear()
  }, [key, tabs, link, linked, selected])
  return selected
}

/** Subscribe to the shared card dock state for this run and surface. */
export function useCardDockState(
  run: Pick<ApiRun, 'id' | 'cards' | 'cardUis'>,
  surface: DockSurface,
  compact: boolean,
  host?: CardViewHost | undefined,
): CardDockState {
  useSyncExternalStore(subscribeDockMemory, getDockMemorySnapshot, getDockMemorySnapshot)

  const model = useMemo(() => buildDockModel(run, host), [run, host])
  const key = memoryKeyOf(run.id, surface)
  const resolvedId = useSelectedTab(model.tabs, key, surface, compact, host?.needsYou)
  const nextMemoryEntry = useMemo(
    () => buildMemoryEntry(model.tabs, resolvedId),
    [model.tabs, resolvedId],
  )

  useEffect(() => {
    if (model.tabs.length === 0) return
    const previous = dockMemory.get(key)
    if (sameMemoryEntry(previous, nextMemoryEntry)) return
    // The marker stays while the dock stays folded, so a later refresh does not drop it.
    const closedActive = resolvedId === null ? (closedActiveOf(previous, model.tabs) ?? previous?.closedActive) : undefined
    writeDockMemory(key, closedActive ? { ...nextMemoryEntry, closedActive } : nextMemoryEntry)
  }, [key, model.tabs, resolvedId, nextMemoryEntry])

  const activeTab = resolvedId ? model.tabs.find((tab) => tab.id === resolvedId) : undefined
  const panelTab = host?.besideNeedsYou ? undefined : activeTab

  const clickTab = useCallback((tab: DockTab) => {
    if (host?.besideNeedsYou) {
      flushSync(() => {
        writeDockMemory(key, buildMemoryEntry(model.tabs, tab.id))
      })
      host.onFocusNeedsYou?.()
      return
    }
    const nextId = resolvedId === tab.id ? null : tab.id
    writeDockMemory(key, buildMemoryEntry(model.tabs, nextId))
  }, [key, resolvedId, model.tabs, host])

  const latestRef = useRef({ key, tabs: model.tabs, resolvedId })
  latestRef.current = { key, tabs: model.tabs, resolvedId }

  const settleCard = useCallback((cardId: string) => {
    const latest = latestRef.current
    if (latest.key !== key) return
    const remaining = remainingTabsWithoutCard(latest.tabs, cardId)
    if (remaining.length === 0) {
      clearDockMemoryKey(key)
      return
    }
    if (itemIdsOfTabs(latest.tabs).includes(cardId)) {
      const nextId = nextTabAfterOwnSettle(latest.tabs, cardId, latest.resolvedId)
      writeDockMemory(key, buildMemoryEntry(remaining, nextId))
      return
    }
    // The run refresh removed the card before this call, so the dock already applied the general rule.
    if (latest.resolvedId !== null) return
    const memory = dockMemory.get(key)
    const nextId = tabAfterClosedActive(memory?.closedActive ?? closedActiveOf(memory, remaining), remaining, cardId)
    if (nextId !== undefined) writeDockMemory(key, buildMemoryEntry(remaining, nextId))
  }, [key])

  return { model, activeTab, panelTab, clickTab, settleCard }
}
