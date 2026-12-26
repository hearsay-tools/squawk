import { isSkillInputEcho } from './thread-skill-input'
import { previewAvailable } from '@/lib/capabilities'
import { useCallback, useMemo, type ReactNode } from 'react'
import { TaskFileScope } from './task-file-scope'
import { ReportMessageKeyContext } from './report-cards'
import { PermissionCard } from './permission-card'
import { AskAnswers } from './ask-answers'

import type { AgentInput, ApiRun } from '@open-mercato/cezar-api-client'
import { isOpenCardPhase } from '@open-mercato/cezar-api-client/contract/cards'
import { matchesQuestionCardAsk, questionCardAsk, threadAskFromQuestionCard } from '@/components/card-views'

import { groupThreadItems, type ThreadBlock } from './thread-groups'
import {
  AssistantMessage,
  ContextGroup,
  ImageItem,
  NoteLine,
  ProviderAuthRequiredCard,
  ReasoningItem,
  HookCard,
  ToolCard,
  ToolStreak,
  UserBubble,
} from './thread-items'
import { WorkerConversationGroup } from './conversation-card'
import { ThreadCardCache } from './thread-open-cards'
import { threadRenderMode } from './thread-scroll'
import { DaySeparator, TurnTime, localDayKey } from './thread-time'
import {
  JumpToLatestPill,
  ThreadRows,
  useThreadScroll,
  type ThreadRow,
  type ThreadScrollControls,
} from './thread-scroller'
import { PENDING_ASK_SECTION_ID } from './pending-ask-navigation'
import type { ThreadAsk, ThreadPermission, ThreadEntry, ThreadPreviewServer, ThreadState } from './thread-state'
import { usePreviewPane } from './preview/preview-state'
import { PreviewServerCard } from './preview/server-card'
import { useHealth } from '@/api/queries'
import type { RunHistoryState } from '@/api/run-history'
import { pinnedAskOf } from '@open-mercato/cezar-api-client/contract/pending-ask'
import { conversationDeliveryLabel, type RecipientBackendMap, type TaskTitleMap } from './conversation-presentation'
import { ConversationNavigation, ConversationViewerParent, type ConversationTarget } from './conversation-navigation'

export interface TranscriptUserMessage {
  text: string
  ask?: ThreadAsk | undefined
  imageCount?: number | undefined
  images?: readonly string[] | undefined
  /** When this message was sent — or, for a still-queued one, when it was queued (#941). */
  ts?: string | undefined
}

export interface TranscriptSection {
  id: string
  userMessage?: TranscriptUserMessage
  /** Keeps the main renderer's established keys while allowing generic section ids. */
  userMessageKey?: string
  entries: readonly ThreadEntry[]
  /** The turn's own clock (#941): when it opened, and when the agent finished it. Absent on the
   *  initial-prompt, queued and attributed-agent sections, which have no turn boundaries. */
  startedAt?: string | undefined
  completedAt?: string
  /** Whether this section's stamp may move the thread's day cursor (#941). Default true; false
   *  for a section rendered OUT of chronological order, whose date says nothing about where the
   *  conversation below it sits in time. See `buildTranscriptRows`. */
  inDaySequence?: boolean
}

export interface TranscriptMessageActions {
  onEdit?: ((text: string) => Promise<void>) | undefined
  onRemove?: (() => Promise<void>) | undefined
  editLabel?: string | undefined
  removeLabel?: string | undefined
}

export interface TranscriptRowModel {
  key: string
  /** Stable identity of the last entry in this row, when the row has an entry. */
  identity?: string | undefined
  scope: string
  content:
    | { kind: 'user-message'; message: TranscriptUserMessage }
    | { kind: 'block'; block: ThreadBlock }
    | { kind: 'day-separator'; ts: string }
    | { kind: 'turn-time'; completedAt: string; startedAt?: string | undefined }
}

export interface SessionTranscriptProps {
  projectId?: string | undefined
  runId: string
  viewId: string
  sections: readonly TranscriptSection[]
  mode: 'document' | 'panel'
  empty?: ReactNode
  /** Injects the run-aware reply behavior without coupling this view to run data or stores. */
  renderAsk?: ((ask: ThreadAsk) => ReactNode) | undefined
  renderPermission?: ((permission: ThreadPermission) => ReactNode) | undefined
  messageActions?: Readonly<Record<string, TranscriptMessageActions>> | undefined
  /** Main-document integration preserves the shell's existing dock-owned jump pill. */
  scrollControls?: ThreadScrollControls
  renderMode?: 'flat' | 'virtual'
  taskTitles?: TaskTitleMap | undefined
  recipientBackends?: RecipientBackendMap | undefined
  /** The viewing task's parent, so a family message row can say "parent" or "worker". */
  parentRunId?: string | undefined
}

function overlayAgentInputDelivery(input: AgentInput): 'queued' | 'delivered' | 'consumed' {
  if (input.consumedAt) return 'consumed'
  if (input.deliveredAt) return 'delivered'
  return 'queued'
}

/** Receipts on the run record win over the enqueue-time event snapshot (#971). Copy notes; never mutate thread state. */
function overlayAgentInputNotes(run: ApiRun, entries: readonly ThreadEntry[]): readonly ThreadEntry[] {
  const receipts = new Map((run.agentInputs ?? []).map(input => [input.id, overlayAgentInputDelivery(input)] as const))
  if (receipts.size === 0) return entries
  let changed = false
  const next = entries.map(entry => {
    if (entry.kind !== 'note' || !entry.id.startsWith('agent-input:')) return entry
    const delivery = receipts.get(entry.id.slice('agent-input:'.length))
    if (!delivery || entry.delivery === delivery) return entry
    changed = true
    return { ...entry, delivery }
  })
  return changed ? next : entries
}

// Moved to `pending-ask-navigation`; kept importable from here.
export { PENDING_ASK_SECTION_ID }

/** Every open question card's `ask` and any standalone pending ask keeps its original place as a
 *  marker (`placement: 'origin'`), while its answerable copy lives in the card dock (or pinned in
 *  read-only supervised task transcripts). Any other unresolved ask on screen was answered in a
 *  page the view no longer holds, and renders as answered (hearsay-tools/squawk#5232). */
function isOpenCardAsk(run: Pick<ApiRun, 'cards'>, entry: ThreadAsk): boolean {
  return (run.cards ?? []).some((card) => isOpenCardPhase(card.phase) && matchesQuestionCardAsk(card, entry))
}

function placeAsk(
  entry: ThreadEntry,
  run: Pick<ApiRun, 'cards'>,
  pendingAskId: string | null,
  pinnedAsk: ThreadAsk | undefined,
): ThreadEntry {
  if (entry.kind !== 'ask') return entry
  if (isOpenCardAsk(run, entry)) return { ...entry, placement: 'origin' }
  if (entry.id === pendingAskId) return pinnedAsk !== undefined ? { ...entry, placement: 'origin' } : entry
  return entry.resolved ? entry : { ...entry, resolved: true }
}

/** Collect every open `ThreadAsk` to pin in a read-only transcript: all open `question` cards in
 *  `run.cards` (skipping any whose matching ask in `currentThread` is already resolved, and
 *  in the place of the live transcript entry when loaded) plus any uncovered standalone ask. */
function openAsksForPinning(
  run: Pick<ApiRun, 'cards' | 'delegation'>,
  currentThread: ThreadState,
  pinnedAsk: ThreadAsk | undefined,
): ThreadAsk[] {
  const transcriptAsks = currentThread.turns
    .flatMap(turn => turn.items)
    .filter((entry): entry is ThreadAsk => entry.kind === 'ask')
  const pinned: ThreadAsk[] = []
  for (const card of run.cards ?? []) {
    if (!isOpenCardPhase(card.phase)) continue
    const live = transcriptAsks.find((entry) => matchesQuestionCardAsk(card, entry))
    if (live?.resolved) continue
    const ask = questionCardAsk(card, run, live)
    if (ask) pinned.push(ask)
  }
  if (pinnedAsk && !pinned.some((entry) => entry.id === pinnedAsk.id || (entry.askSeq !== undefined && entry.askSeq === pinnedAsk.askSeq))) {
    pinned.push(pinnedAsk)
  }
  return pinned
}

/** Total open questions across all open `question` cards (excluding cards whose ask is already
 *  resolved in `currentThread`) and any uncovered standalone pending ask. */
export function openQuestionCountOf(
  run: Pick<ApiRun, 'cards' | 'delegation'>,
  standaloneAsk: ThreadAsk | undefined,
  currentThread?: ThreadState | undefined,
): number {
  const transcriptAsks = currentThread
    ? currentThread.turns.flatMap(turn => turn.items).filter((entry): entry is ThreadAsk => entry.kind === 'ask')
    : []
  let count = 0
  let coveredStandalone = false
  for (const card of run.cards ?? []) {
    if (!isOpenCardPhase(card.phase)) continue
    const ask = threadAskFromQuestionCard(card, run)
    if (!ask) continue
    const matched = transcriptAsks.find((entry) => matchesQuestionCardAsk(card, entry))
    if (matched?.resolved) continue
    count += ask.questions.length
    if (standaloneAsk && matchesQuestionCardAsk(card, standaloneAsk)) coveredStandalone = true
  }
  if (standaloneAsk && !coveredStandalone) count += standaloneAsk.questions.length
  return count
}

const presentedEntries = new WeakMap<readonly ThreadEntry[], readonly ThreadEntry[]>()

/** Reconciliation can copy asks and receipts. Reuse the last equal presentation per turn. */
function stablePresentedEntries(source: readonly ThreadEntry[], next: readonly ThreadEntry[]): readonly ThreadEntry[] {
  const previous = presentedEntries.get(source)
  if (previous?.length === next.length && next.every((entry, index) => {
    const old = previous[index]!
    return entry === old || (Object.keys(entry).length === Object.keys(old).length &&
      Object.entries(entry).every(([key, value]) => value === old[key as keyof ThreadEntry]))
  })) return previous
  presentedEntries.set(source, next)
  return next
}

/** The pending question as the history says it: a native ask's `ask.requested` or the oldest open
 *  `question` card's (`pinnedAskOf`, progressive history), or the open card of the thread, and
 *  whether the current context still loads. */
export function pendingThreadAsk(history: RunHistoryState | undefined, currentThread: ThreadState, run: Pick<ApiRun, 'cards'> | undefined) {
  const pendingAsk = history ? pinnedAskOf(run, history.currentEvents) : undefined
  const transcriptAsk = history
    ? pendingAsk !== undefined
    : currentThread.turns.some(turn => turn.items.some(item => item.kind === 'ask' && !item.resolved))
  // The thread's ask by its `seq`: a question card's `askRequestId` can be a redacted copy.
  const pendingAskId = history
    ? (pendingAsk && currentThread.turns.flatMap(turn => turn.items).find((item): item is ThreadAsk => item.kind === 'ask' && item.askSeq === pendingAsk.seq)?.id) ?? pendingAsk?.requestId
    : currentThread.turns.flatMap(turn => turn.items).reverse().find(item => item.kind === 'ask' && !item.resolved)?.id
  const historyLoading = history !== undefined && (history.isPending || history.contextPending)
  return { pendingAsk, transcriptAsk, pendingAskId, historyLoading }
}

/** The question pinned under the transcript: the open card the current context names. None while
 *  the context loads. Session's pinned card and the Question view read it. */
export function pinnedThreadAsk(history: RunHistoryState | undefined, currentThread: ThreadState, run: Pick<ApiRun, 'cards'> | undefined): ThreadAsk | undefined {
  const { pendingAskId, historyLoading } = pendingThreadAsk(history, currentThread, run)
  return findPendingThreadAsk(currentThread, historyLoading ? undefined : (pendingAskId ?? null))
}

/** Look up the active unresolved ask from compact current state without rendering it as a transcript row. */
export function findPendingThreadAsk(
  currentThread: ThreadState,
  pendingAskId: string | null | undefined,
): ThreadAsk | undefined {
  if (pendingAskId === undefined || pendingAskId === null) return undefined
  return currentThread.turns
    .flatMap(turn => turn.items)
    .find((entry): entry is ThreadAsk => entry.kind === 'ask' && entry.id === pendingAskId && !entry.resolved)
}

function turnTranscriptSection(
  run: ApiRun,
  turn: ThreadState['turns'][number],
  isLastTurn: boolean,
  answeredAsks: ReadonlySet<string | undefined>,
  pendingAskId: string | null | undefined,
  pinnedAsk: ThreadAsk | undefined,
  currentPermissions: ReadonlyMap<string, ThreadPermission>,
  visiblePermissions: Set<string>,
): TranscriptSection {
  const items = run.status === 'review' && isLastTurn ? withoutReviewGateEcho(turn.items) : turn.items
  return {
    id: turn.id,
    userMessageKey: `${turn.id}:user`,
    ...(turn.userMessage !== undefined
      ? {
          userMessage: {
            text: turn.userMessage.text,
            ask: turn.userMessage.ask,
            imageCount: turn.userMessage.imageCount,
            images: turn.userMessage.images,
            ...(turn.userMessage.ts !== undefined ? { ts: turn.userMessage.ts } : {}),
          },
        }
      : {}),
    ...(turn.startedAt !== undefined ? { startedAt: turn.startedAt } : {}),
    ...(turn.completed?.ts !== undefined ? { completedAt: turn.completed.ts } : {}),
    entries: stablePresentedEntries(turn.items, overlayAgentInputNotes(run, items.filter(entry => !run.task || !isSkillInputEcho(entry, 'opening')).map(entry => {
      if (entry.kind === 'ask' && answeredAsks.has(entry.id)) return { ...entry, placement: 'origin' as const }
      if (pendingAskId !== undefined && entry.kind === 'ask') return placeAsk(entry, run, pendingAskId, pinnedAsk)
      if (entry.kind !== 'permission') return entry
      visiblePermissions.add(entry.requestId)
      return currentPermissions.get(entry.requestId) ?? (entry.status === 'pending' ? { ...entry, status: 'expired' as const } : entry)
    }))),
  }
}

/** The main run record plus reduced turns, without rendering or backend inspection. */
export function mainTranscriptSections(
  run: ApiRun,
  thread: ThreadState,
  currentThread: ThreadState = thread,
  /** The pending ask from current state: an id, `null` when current state says none is pending,
   *  or omitted when the caller does not know (no placement and no reconciliation then). */
  pendingAskId?: string | null,
  options?: { pinPendingAskInTranscript?: boolean; includeTask?: boolean },
): TranscriptSection[] {
  const pinnedAsk = findPendingThreadAsk(currentThread, pendingAskId)
  const pinInTranscript = options?.pinPendingAskInTranscript !== false
  const includeTask = options?.includeTask !== false
  const currentPermissions = new Map(currentThread.turns.flatMap(turn => turn.items).filter((entry): entry is ThreadPermission => entry.kind === 'permission').map(entry => [entry.requestId, entry]))
  const visiblePermissions = new Set<string>()
  const answeredAsks = new Set(thread.turns.map(turn => turn.userMessage?.ask?.id))
  const sections: TranscriptSection[] = []
  if (run.task && includeTask) {
    sections.push({
      id: 'task',
      userMessageKey: 'task',
      // The initial prompt is not an event — the run record is where its clock lives (#941).
      userMessage: { text: run.task, images: run.taskImages ?? [], ts: run.createdAt },
      entries: [],
    })
  }
  for (const message of run.queuedMessages ?? []) {
    sections.push({
      id: `queued:${message.id}`,
      userMessageKey: `queued:${message.id}`,
      // Stamped with when it was QUEUED. Once it is sent, this section is gone and the turn's own
      // event `ts` takes over — the two differ, and that is the honest reading of both.
      userMessage: { text: message.text, images: message.images ?? [], ts: message.createdAt },
      // The stack renders here, above every turn, but is queued LAST: a message stacked onto a
      // run continued the next day is newer than the whole transcript beneath it. Its own stamp
      // stays on its bubble; it must not date the older turns below it (#941).
      inDaySequence: false,
      entries: [],
    })
  }
  const lastTurn = thread.turns.at(-1)
  for (const turn of thread.turns) {
    sections.push(turnTranscriptSection(run, turn, turn === lastTurn, answeredAsks, pendingAskId, pinnedAsk, currentPermissions, visiblePermissions))
  }
  // Compact context keeps live approvals older than the visible page. Put those cards at
  // the live edge until loading older history supplies their original transcript position.
  const missing = [...currentPermissions.values()].filter(entry => entry.status === 'pending' && !visiblePermissions.has(entry.requestId))
  if (missing.length > 0) sections.push({ id: 'pending-permissions', entries: missing, inDaySequence: false })
  if (pinInTranscript) {
    const section = pinnedAskSection(run, currentThread, pendingAskId, pinnedAsk)
    if (section) sections.push(section)
  }
  return sections
}

function pinnedAskSection(
  run: ApiRun,
  currentThread: ThreadState,
  pendingAskId: string | null | undefined,
  pinnedAsk: ThreadAsk | undefined,
): TranscriptSection | undefined {
  const pinnedAsks = pendingAskId === undefined
    ? (pinnedAsk ? [pinnedAsk] : [])
    : openAsksForPinning(run, currentThread, pinnedAsk)
  if (pinnedAsks.length === 0) return undefined
  return {
    id: PENDING_ASK_SECTION_ID,
    entries: pinnedAsks.map((entry) => ({ ...entry, placement: 'pinned' as const })),
    inDaySequence: false,
  }
}

/** The settlement's lifecycle line for a run that rests at review (`run-settlement.ts`). */
const REVIEW_GATE_NOTE = 'changes ready for review'

/** While the review gate shows, the closed footer and the review panel already say the run waits
 *  for review, so the last turn drops the settlement's own line instead of stating it a third time.
 *  Earlier turns keep theirs: they record review rounds that feedback already answered. */
function withoutReviewGateEcho(items: readonly ThreadEntry[]): readonly ThreadEntry[] {
  return items.filter(entry => !(entry.kind === 'note' && entry.tone === 'dim' && entry.text.startsWith(REVIEW_GATE_NOTE)))
}

/** The row holding one copy of an ask, for navigation between the marker and the pinned card. */
export function askRow(
  rows: readonly TranscriptRowModel[],
  askId: string,
  placement: 'origin' | 'pinned',
  askSeq?: number | undefined,
): { key: string; index: number } | undefined {
  const index = rows.findIndex(({ content }) =>
    content.kind === 'block' && content.block.kind === 'entry' && content.block.entry.kind === 'ask' &&
    content.block.entry.placement === placement &&
    (content.block.entry.id === askId || (askSeq !== undefined && content.block.entry.askSeq === askSeq)))
  return index < 0 ? undefined : { key: rows[index]!.key, index }
}

/** One attributed agent stream becomes one ordinary transcript section. */
export function agentTranscriptSections(
  agentId: string,
  entries: readonly ThreadEntry[],
): TranscriptSection[] {
  return [{ id: `agent:${agentId}`, entries }]
}

/** When a section happened, for the day-separator comparison: the turn opens with the user's
 *  message when there is one, otherwise with the agent's own boundary stamps. Sections held out
 *  of the day sequence report nothing, so they neither draw a rule nor move the cursor. */
function sectionStamp(section: TranscriptSection): string | undefined {
  if (section.inDaySequence === false) return undefined
  return section.userMessage?.ts ?? section.startedAt ?? section.completedAt
}

/**
 * Pure flattening and grouping shared by document and panel surfaces.
 *
 * Day separators and the turn's closing time are ROWS of their own (#941), never content folded
 * into a neighbour: both render modes measure rows, and a stamp injected into an existing row
 * would change its height between virtua's measure and its paint.
 */
/** An agent message row. Two in a row sit close together (hearsay-tools/squawk#5093). */
function isMessageRow(row: TranscriptRowModel | undefined): boolean {
  return row?.content.kind === 'block' && row.content.block.kind === 'worker-conversation'
}

function lastThreadEntryId(block: ThreadBlock): string | undefined {
  switch (block.kind) {
    case 'entry':
      return block.entry.id
    case 'tool-card':
      return block.item.id
    case 'context-group':
      return block.tools.at(-1)?.id
    case 'streak':
      return block.blocks.at(-1) === undefined ? undefined : lastThreadEntryId(block.blocks.at(-1)!)
    case 'worker-conversation':
      return block.batches.at(-1)?.messages.at(-1)?.id
  }
}

function transcriptRowIdentity(content: TranscriptRowModel['content']): string | undefined {
  return content.kind === 'block' ? lastThreadEntryId(content.block) : undefined
}

export function buildTranscriptRows(
  sections: readonly TranscriptSection[],
  _runId: string,
): TranscriptRowModel[] {
  const rows: TranscriptRowModel[] = []
  /** The latest local day the thread has shown, as a sortable `YYYY-MM-DD`. Sections with no
   *  stamp at all (attributed agent streams, old recordings) leave it alone rather than breaking
   *  the run of dates, as do sections held out of the sequence — the stack renders above the
   *  turns but is queued after them, and letting it set the cursor would both date the older
   *  turns wrongly and swallow the real boundary below. A separator is drawn only when the day
   *  moves FORWARD: the initial prompt is stamped from the run record while the turns below it
   *  are stamped from events, so a section that reads as older than what is already on screen is
   *  disorder, not a new day, and a "Yesterday" rule under today's turns would state something
   *  false. */
  let lastDay: string | undefined
  for (const section of sections) {
    const stamp = sectionStamp(section)
    const day = localDayKey(stamp)
    if (day !== undefined && stamp !== undefined && (lastDay === undefined || day > lastDay)) {
      // Only BETWEEN days: the first dated section needs no separator above it.
      if (lastDay !== undefined) {
        rows.push({
          key: `${section.id}:day-separator`,
          scope: section.id,
          content: { kind: 'day-separator', ts: stamp },
        })
      }
      lastDay = day
    }
    if (section.userMessage !== undefined) {
      rows.push({
        key: section.userMessageKey ?? `${section.id}:user`,
        scope: section.id,
        content: { kind: 'user-message', message: section.userMessage },
      })
    }
    for (const block of groupThreadItems(section.entries)) {
      rows.push({
        key: `${section.id}:${block.id}`,
        scope: section.id,
        content: { kind: 'block', block },
      })
    }
    if (section.completedAt !== undefined) {
      rows.push({
        key: `${section.id}:turn-time`,
        scope: section.id,
        content: {
          kind: 'turn-time',
          completedAt: section.completedAt,
          ...(section.startedAt !== undefined ? { startedAt: section.startedAt } : {}),
        },
      })
    }
  }
  return rows.map((row) => {
    const identity = transcriptRowIdentity(row.content)
    return identity === undefined ? row : { ...row, identity }
  })
}

/**
 * Marks the task thread's scroll container `data-scrolled-top` while it is scrolled down, so its
 * stylesheet fades the top edge (hearsay-tools/squawk#5158). The container belongs to the route,
 * so a hidden probe inside it finds it. A static mask, not a scroll-driven animation: nothing keeps
 * running while the reader does not scroll.
 */
function useScrolledTopProbe() {
  return useCallback((probe: HTMLElement | null) => {
    const scroller = probe?.closest<HTMLElement>('[data-slot="thread-transcript"]')
    if (!scroller) return undefined
    const mark = () => {
      if (scroller.scrollTop > 0) scroller.dataset.scrolledTop = 'true'
      else delete scroller.dataset.scrolledTop
    }
    mark()
    scroller.addEventListener('scroll', mark, { passive: true })
    return () => {
      scroller.removeEventListener('scroll', mark)
      delete scroller.dataset.scrolledTop
    }
  }, [])
}

export function SessionTranscript({
  projectId,
  runId,
  viewId,
  sections,
  mode,
  empty,
  renderAsk,
  renderPermission,
  messageActions,
  scrollControls,
  renderMode,
  taskTitles,
  recipientBackends,
  parentRunId,
}: SessionTranscriptProps) {
  const rowModels = useMemo(() => buildTranscriptRows(sections, runId), [sections, runId])
  const internalScroll = useThreadScroll(`${runId}:${viewId}`, { surface: mode })
  const controls = scrollControls ?? internalScroll
  const navigation = useMemo(() => {
    const targets = new Map<string, ConversationTarget>()
    rowModels.forEach((row, rowIndex) => {
      if (row.content.kind !== 'block' || row.content.block.kind !== 'worker-conversation') return
      for (const batch of row.content.block.batches) {
        for (const message of batch.messages) targets.set(message.messageId, { message, rowKey: row.key, rowIndex })
      }
    })
    const replies = new Map<string, ConversationTarget[]>()
    for (const target of targets.values()) {
      const { message } = target
      if (message.messageKind !== 'reply' || !message.requestId) continue
      const siblings = replies.get(message.requestId) ?? []
      siblings.push(target)
      replies.set(message.requestId, siblings)
    }
    return { targets, replies, navigate: (target: ConversationTarget) => controls.jumpToRow(target.rowKey, target.rowIndex) }
  }, [rowModels, controls.jumpToRow])
  const rows = useMemo<ThreadRow[]>(
    () =>
      rowModels.map((row, index) => ({
        key: row.key,
        ...(row.identity === undefined ? {} : { identity: row.identity }),
        node: renderRowContent(row, messageActions?.[row.key], renderAsk, renderPermission, runId, taskTitles, recipientBackends),
        tight: isMessageRow(row) && isMessageRow(rowModels[index + 1]),
      })),
    [messageActions, renderAsk, renderPermission, rowModels, runId, taskTitles, recipientBackends],
  )
  const rowMode = renderMode ?? threadRenderMode('', rows.length)
  const scrolledTopProbe = useScrolledTopProbe()

  const transcript =
    rows.length === 0 ? (
      empty ?? null
    ) : (
      <ThreadRows runId={`${runId}:${viewId}`} rows={rows} mode={rowMode} controls={controls} />
    )

  return (
    <TaskFileScope runId={runId} projectId={projectId}>
    <ThreadCardCache runId={projectId ? `${projectId}/${runId}` : runId}>
      <ConversationNavigation.Provider value={navigation}>
      <ConversationViewerParent.Provider value={parentRunId}>
      {mode === 'panel' ? (
        <div
          data-slot="transcript-viewport"
          aria-label="Agent transcript"
          role="region"
          tabIndex={0}
          className="relative flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable]"
        >
          <div data-slot="subagent-stream" className="flex flex-col px-5 py-4">
            {transcript}
          </div>
          {controls.pillVisible ? (
            <div className="pointer-events-none sticky inset-x-0 bottom-4 flex justify-center">
              <JumpToLatestPill onJump={controls.jumpToLatest} />
            </div>
          ) : null}
        </div>
      ) : (
        <>
          <span hidden data-slot="transcript-scroll-probe" ref={scrolledTopProbe} />
          {transcript}
        </>
      )}
      </ConversationViewerParent.Provider>
      </ConversationNavigation.Provider>
    </ThreadCardCache>
    </TaskFileScope>
  )
}

function renderRowContent(
  row: TranscriptRowModel,
  actions: TranscriptMessageActions | undefined,
  renderAsk: ((ask: ThreadAsk) => ReactNode) | undefined,
  renderPermission: ((permission: ThreadPermission) => ReactNode) | undefined,
  runId: string,
  taskTitles?: TaskTitleMap,
  recipientBackends?: RecipientBackendMap,
): ReactNode {
  switch (row.content.kind) {
    case 'user-message':
      return <TranscriptUserBubble message={row.content.message} actions={actions} />
    case 'day-separator':
      return <DaySeparator ts={row.content.ts} />
    case 'turn-time':
      return (
        <TurnTime
          completedAt={row.content.completedAt}
          {...(row.content.startedAt !== undefined ? { startedAt: row.content.startedAt } : {})}
        />
      )
    case 'block':
      return (
        <ThreadBlockRenderer
          block={row.content.block}
          scope={row.scope}
          renderAsk={renderAsk} renderPermission={renderPermission}
          runId={runId}
          taskTitles={taskTitles}
          recipientBackends={recipientBackends}
        />
      )
    default:
      return assertNever(row.content)
  }
}

function TranscriptUserBubble({
  message,
  actions,
}: {
  message: TranscriptUserMessage
  actions?: TranscriptMessageActions | undefined
}) {
  return (
    <UserBubble
      text={message.text}
      imageCount={message.imageCount}
      images={message.images}
      {...(message.ts !== undefined ? { ts: message.ts } : {})}
      onEdit={actions?.onEdit}
      onRemove={actions?.onRemove}
      editLabel={actions?.editLabel}
      removeLabel={actions?.removeLabel}
    >
      {message.ask ? <div data-slot="ask-card" data-resolved="true"><AskAnswers ask={message.ask} /></div> : undefined}
    </UserBubble>
  )
}

function ThreadBlockRenderer({
  block,
  scope,
  renderAsk,
  renderPermission,
  runId,
  taskTitles,
  recipientBackends,
}: {
  block: ThreadBlock
  scope: string
  renderAsk?: ((ask: ThreadAsk) => ReactNode) | undefined
  renderPermission?: ((permission: ThreadPermission) => ReactNode) | undefined
  runId: string
  taskTitles?: TaskTitleMap | undefined
  recipientBackends?: RecipientBackendMap | undefined
}): ReactNode {
  switch (block.kind) {
    case 'entry':
      return <ReportMessageKeyContext.Provider value={`${scope}:${block.entry.id}`}><ThreadEntryRenderer entry={block.entry} scope={scope} renderAsk={renderAsk} renderPermission={renderPermission} runId={runId} taskTitles={taskTitles} recipientBackends={recipientBackends} /></ReportMessageKeyContext.Provider>
    case 'tool-card':
      return (
        <ToolCard
          item={block.item}
          nested={block.children}
          cacheKey={`${scope}:${block.id}`}
          renderNested={(entries, nestedScope) => (
            <GroupedEntries entries={entries} scope={nestedScope} renderAsk={renderAsk} renderPermission={renderPermission} runId={runId} taskTitles={taskTitles} recipientBackends={recipientBackends} />
          )}
        />
      )
    case 'context-group':
      return <ContextGroup group={block} scope={scope} />
    case 'streak':
      return (
        <ToolStreak count={block.count}>
          {block.blocks.map((inner) => (
            <ThreadBlockRenderer key={inner.id} block={inner} scope={scope} renderAsk={renderAsk} renderPermission={renderPermission} runId={runId} taskTitles={taskTitles} recipientBackends={recipientBackends} />
          ))}
        </ToolStreak>
      )
    case 'worker-conversation':
      return <WorkerConversationGroup block={block} runId={runId} taskTitles={taskTitles} recipientBackends={recipientBackends} />
    default:
      return assertNever(block)
  }
}

function GroupedEntries({
  entries,
  scope,
  renderAsk,
  renderPermission,
  runId,
  taskTitles,
  recipientBackends,
}: {
  entries: readonly ThreadEntry[]
  scope: string
  renderAsk?: ((ask: ThreadAsk) => ReactNode) | undefined
  renderPermission?: ((permission: ThreadPermission) => ReactNode) | undefined
  runId: string
  taskTitles?: TaskTitleMap | undefined
  recipientBackends?: RecipientBackendMap | undefined
}) {
  return groupThreadItems(entries).map((block) => (
    <ThreadBlockRenderer key={block.id} block={block} scope={scope} renderAsk={renderAsk} renderPermission={renderPermission} runId={runId} taskTitles={taskTitles} recipientBackends={recipientBackends} />
  ))
}

function ThreadEntryRenderer({
  entry,
  scope,
  renderAsk,
  renderPermission,
  runId,
  taskTitles,
  recipientBackends,
}: {
  entry: ThreadEntry
  scope: string
  renderAsk?: ((ask: ThreadAsk) => ReactNode) | undefined
  renderPermission?: ((permission: ThreadPermission) => ReactNode) | undefined
  runId: string
  taskTitles?: TaskTitleMap | undefined
  recipientBackends?: RecipientBackendMap | undefined
}): ReactNode {
  switch (entry.kind) {
    case 'message':
      return entry.role === 'assistant' ? (
        <AssistantMessage text={entry.text} ts={entry.ts} />
      ) : (
        <UserBubble text={entry.text} ts={entry.ts} />
      )
    case 'reasoning':
      return <ReasoningItem text={entry.text} ts={entry.ts} />
    case 'tool':
      return <ToolCard item={entry} cacheKey={`${scope}:${entry.id}`} />
    case 'note':
      return entry.attribution ? <div className="min-w-0 rounded-md border border-border px-4 py-3 text-sm">
        <p className="mb-2 break-all text-xs text-muted-foreground">{entry.attribution.source === 'agent'
          ? `Agent input from parent ${entry.attribution.parentRunId}`
          : `Worker lifecycle context for parent ${entry.attribution.parentRunId}`}{entry.delivery ? ` · ${conversationDeliveryLabel(entry.delivery)}` : ''}</p>
        <NoteLine note={entry} />
      </div> : <NoteLine note={entry} />
    case 'conversation':
      return (
        <WorkerConversationGroup
          runId={runId}
          taskTitles={taskTitles}
          recipientBackends={recipientBackends}
          block={{
            kind: 'worker-conversation',
            id: entry.id,
            batches: [{
              id: entry.id,
              kind: entry.messageKind,
              text: entry.text,
              senderRunId: entry.senderRunId,
              messages: [entry],
            }],
          }}
        />
      )
    case 'image':
      return <ImageItem image={entry} />
    case 'ask':
      return renderAsk !== undefined ? (
        renderAsk(entry)
      ) : (
        <div data-slot="ask-card" className="rounded-lg border border-border bg-card px-4 py-3 text-sm">
          The agent asked a question. Open the main session to answer it.
        </div>
      )
    case 'permission':
      return renderPermission ? renderPermission(entry) : <PermissionCard permission={entry} runId={runId} />
    case 'provider-auth-required':
      return <ProviderAuthRequiredCard incident={entry} />
    case 'preview-server':
      return <PreviewServerEntry entry={entry} />
    case 'hook':
      return <HookCard item={entry} cacheKey={`${scope}:${entry.id}`} />
    default:
      return assertNever(entry)
  }
}

/** The card with its pane wiring: no action when the task view hosts no pane or the server has preview off. */
function PreviewServerEntry({ entry }: { entry: ThreadPreviewServer }) {
  const pane = usePreviewPane()
  const available = previewAvailable(useHealth().data)
  // 5.15: with the worktree gone, no card may offer to run the command "in this task's worktree".
  const shown: ThreadPreviewServer = pane?.worktreeRemoved
    ? { kind: 'preview-server', id: entry.id, server: entry.server, state: 'unavailable' }
    : entry
  return (
    <PreviewServerCard
      entry={shown}
      inPreview={pane !== null && pane.open && pane.port === entry.server.port}
      onOpen={pane !== null && available ? pane.openPane : undefined}
    />
  )
}

function assertNever(value: never): never {
  throw new Error(`Unhandled transcript variant: ${JSON.stringify(value)}`)
}
