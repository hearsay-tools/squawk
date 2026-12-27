import { isSkillInputEcho } from './thread-skill-input'
import type {
  RunEvent,
  Runner,
  RunStatus,
  ConversationMessage,
  PlanEntry,
  RequestOutcome,
  StopReason,
  UiAskQuestion,
  UiItem,
  UiPermissionRequestedEvent,
} from '@open-mercato/cezar-api-client'
import type { PreviewServer, PreviewServerState } from '@open-mercato/cezar-api-client/contract/preview'

import { applyThreadEvent } from './thread-fold-reducers'
import {
  addFailureDetail,
  createFoldState,
  normalizeFailureCause,
  placementReceipt,
  unwrapFailureCause,
  type DraftEntry,
  type DraftFailure,
  type DraftTurn,
  type FoldState,
} from './thread-fold-state'

/**
 * Pure, total fold of ordered v1 and v2 events into turns. Prefer v2 tools; preserve v1-only
 * content. Deduplicate message twins by normalized text only when matching v2 prose exists.
 * Malformed events must not break the transcript. Each event family has its own reducer in
 * `thread-fold-reducers.ts`, over the explicit state in `thread-fold-state.ts`.
 */

/** Which event source contributed a folded failure detail (hearsay-tools/squawk#4018). */
export type ThreadFailureSource = 'assistant' | 'error' | 'session.error' | 'step-end' | 'lifecycle'

/** One additional source folded into a single visible failure entry (hearsay-tools/squawk#4018). */
export interface ThreadFailureDetail {
  source: ThreadFailureSource
  text: string
}

/** A dim/danger transcript line (v1 note/lifecycle/error, v2 non-fatal session.error). */
export interface ThreadNote {
  kind: 'note'
  id: string
  text: string
  tone: 'dim' | 'danger'
  attribution?: { source: 'agent' | 'lifecycle'; parentRunId: string }
  /** Lifecycle/agent-input receipt overlay from `run.agentInputs` (#971). Absent when no receipt. */
  delivery?: 'queued' | 'delivered' | 'consumed'
  icon?: string | undefined
  iconSlot?: string | undefined
  /** The `squawk_done` summary: rendered folded, under a "Done summary" disclosure. */
  summary?: true | undefined
  /** Event time on a done summary note, for task mention resolution. */
  ts?: string | undefined
  /** Other failure sources carrying the same cause folded into this entry (hearsay-tools/squawk#4018). */
  details?: ThreadFailureDetail[] | undefined
}

export type ThreadConversationDelivery = 'queued' | 'delivered' | 'consumed' | 'not-delivered'

export const THREAD_CONVERSATION_PENDING_STATUSES = ['pending'] as const
type ThreadConversationPendingStatus = (typeof THREAD_CONVERSATION_PENDING_STATUSES)[number]

/** A parent/worker or peer conversation envelope, with its request outcome folded onto the request. */
export interface ThreadConversationMessage {
  kind: 'conversation'
  id: string
  messageId: string
  text: string
  senderRunId: string
  recipientRunId: string
  messageKind: ConversationMessage['kind']
  requestId?: string | undefined
  /** `peer` for a message between two root tasks of one project; absent reads as `family`. */
  relationship?: ConversationMessage['relationship'] | undefined
  delivery: ThreadConversationDelivery
  /** Delivery crossed another event or turn since this message was sent. */
  moved?: true
  deliveredAt?: string | undefined
  /** When the recipient's harness reported the model read it (#505). */
  consumedAt?: string | undefined
  recordedAt?: string
  instruction?: string | undefined
  resumed?: true | undefined
  state?: ConversationMessage['state'] | undefined
  createdAt?: string
  requestHash?: string
  deadline?: string | undefined
  outcome?: { status: RequestOutcome['status'] | ThreadConversationPendingStatus; replyId?: string; observedAt?: string }
}

/** An image the run persisted (v1 `image` line: served from `/api/runs/:id/images/…`). */
export interface ThreadImage {
  kind: 'image'
  id: string
  url: string
  name?: string | undefined
}

/**
 * A structured AskUser question the agent posed via `HSQ:ASK` (#473, v2
 * `ask.requested`). The cockpit renders it as clickable option chips. Resolution
 * is client-side: the next `user-message` for the run flips `resolved` and
 * records the reply as `answer`, so a reloaded thread reconstructs the same
 * resolved/pending state from the persisted stream.
 */
export interface ThreadAsk {
  kind: 'ask'
  id: string
  questions: UiAskQuestion[]
  /** Markdown the agent sent with the question (hearsay-tools/cezarion#1458); absent on older asks. */
  context?: string
  /** When the agent asked; omitted when the event time is unreadable. */
  ts?: string | undefined
  resolved: boolean
  answer?: string
  /** The `ask.requested` event seq a routing/fallback event names (#505). */
  askSeq?: number
  /** A worker's question sent to its parent task: answered there, not from this card (#505). */
  routedToParent?: boolean
  parentRunId?: string
  answeredBy?: 'human' | 'parent'
  /** Finish ended the task with the question unanswered (hearsay-tools/cezarion#1260), new input
   *  superseded a worker's fallback question (hearsay-tools/cezarion#1301), or a worker's question
   *  ended with its parent or itself, or could not reach a live parent (hearsay-tools/cezarion#2410). */
  closed?: AskClosedReason
  /** View-only, set by `mainTranscriptSections` (hearsay-tools/cezarion#1495), never by the
   *  reducer: the pending ask's answerable copy after the newest entry, or its original place. */
  placement?: 'origin' | 'pinned' | undefined
}

/** Why an ask closed unanswered. */
export type AskClosedReason = 'finish' | 'superseded' | 'parent-stopped' | 'worker-stopped' | 'undeliverable'

export const THREAD_PERMISSION_STATUSES = ['pending', 'resolved', 'expired'] as const
type ThreadPermissionStatus = (typeof THREAD_PERMISSION_STATUSES)[number]

/** Native approvals belong to the live request that offered the choices, never a later turn. */
export type ThreadPermission = Omit<UiPermissionRequestedEvent, 'type'> & {
  kind: 'permission'
  id: string
  status: ThreadPermissionStatus
  optionId?: string
  reason?: string | undefined
}

/** A persisted, cezar-owned recovery marker for a provider's runtime authentication failure. */
export interface ThreadProviderAuthRequired {
  kind: 'provider-auth-required'
  id: string
  provider: Runner
  authFailureId: string
  profileId?: string
}

/**
 * A dev server the agent registered with `squawk_preview_serve` (#781). One entry per port, placed at
 * the registration event (right after the tool call) and kept current by the later
 * `preview.server-state` events, so the card is right while the pane is closed and in history.
 */
export interface ThreadPreviewServer {
  kind: 'preview-server'
  id: string
  server: PreviewServer
  state: PreviewServerState
  /** When `state` was last set: the registration, or the latest state event. */
  stateAt?: string
  exitCode?: number
  reason?: 'user' | 'idle' | undefined
}

/** Event time belongs to the web transcript, not the backend UiItem protocol. */
export type ThreadMessage = Extract<UiItem, { kind: 'message' }> & {
  ts?: string | undefined
  /** An open assistant message on the live latest turn: deltas still append to its text. */
  streaming?: true | undefined
}
export type ThreadReasoning = Extract<UiItem, { kind: 'reasoning' }> & {
  ts?: string | undefined
}
export type ThreadEntry = Exclude<UiItem, { kind: 'message' | 'reasoning' }> | ThreadMessage | ThreadReasoning | ThreadNote | ThreadImage | ThreadAsk | ThreadPermission | ThreadProviderAuthRequired | ThreadConversationMessage | ThreadPreviewServer

export interface ThreadTurn {
  /** Stable source-derived render key. The opening event sequence survives prepended pages;
   *  ordinal fallback exists only for malformed legacy content with no boundary event. */
  id: string
  /** The protocol-v2 turnId, once known. */
  turnId?: string | undefined
  /** The v1 `user-message` that opened this turn. The FIRST turn usually has none — the initial
   *  prompt is the run's `task`, which the view renders from the run record. `ts` is when that
   *  line was persisted (#941). */
  userMessage?: { text: string; imageCount: number; images: string[]; ts?: string | undefined; ask?: ThreadAsk | undefined }
  /** Wall clock of the event that OPENED this turn — the `user-message` line when there is one,
   *  otherwise `turn.started` (#941). First stamp wins, so the v1 line and the v2 event that
   *  follow each other for the same turn produce one coherent start rather than two. This is the
   *  left-hand side of the turn duration. */
  startedAt?: string | undefined
  items: ThreadEntry[]
  /** Item id → the seqs of the first and the latest event for the item in this turn. Two views
   *  of one run (a history page and the current-state context) order and pick entries by them. */
  itemSeqs?: ReadonlyMap<string, ItemSeqs>
  /** Latest `plan.updated` snapshot seen during this turn (full-replacement semantics). */
  planEntries?: PlanEntry[]
  completed?: { stopReason: StopReason; costUsd?: number; ts?: string | undefined }
}

export interface ItemSeqs {
  first: number
  last: number
}

export interface ThreadState {
  turns: ThreadTurn[]
  /** v2 `session.ended` — the last one wins (each step runs its own session). */
  sessionEnded?: { reason: StopReason; message?: string }
}

export interface ThreadReduceOptions {
  /** The current assistant turn still belongs to a running session. A complete
   * trailing ask block is provisional protocol text until turn-end either
   * emits its card or settles into the readable invalid-marker fallback. */
  activeTurn?: boolean
  /** Pre-folded incremental state supplied by `shared-thread.ts`. */
  fold?: FoldState
}

/** What the strip under the thread says. Pure so the mapping is table-testable. */
/** The danger line under a failed transcript that does not already show the failure. */
export type ThreadFooter = { label: string } | null

/**
 * The plan the dock shows: the LATEST snapshot across all turns (full-replacement semantics —
 * every `plan.updated` supersedes everything before it, including one from an earlier turn).
 * An empty latest snapshot is returned as-is: it replaced the plan with nothing, which is not
 * the same as never having had one.
 */
export function latestPlanEntries(state: ThreadState): PlanEntry[] | undefined {
  for (let i = state.turns.length - 1; i >= 0; i -= 1) {
    const entries = state.turns[i]!.planEntries
    if (entries !== undefined) return entries
  }
  return undefined
}

/**
 * Every file path the run's tool items are known to have touched (edit diffs + read/edit
 * locations), most recently touched first — TODAY'S source for the composer's `@` mentions.
 * R5's `/files` API replaces this with a worktree-wide search through the same composer seam
 * (`getMentionCandidates`); this stays as the offline-honest fallback.
 */
export function threadFilePaths(state: ThreadState): string[] {
  const seen: string[] = []
  for (const turn of state.turns) {
    for (const item of turn.items) {
      if (item.kind !== 'tool') continue
      for (const location of item.locations ?? []) seen.push(location.path)
      for (const diff of item.diffs ?? []) seen.push(diff.path)
    }
  }
  // Later mention beats earlier: keep each path's LAST occurrence, then newest first.
  const deduped = new Set<string>()
  for (let i = seen.length - 1; i >= 0; i -= 1) {
    deduped.add(seen[i]!)
  }
  return [...deduped]
}

function threadCoversFailure(thread: ThreadState | undefined, error: string): boolean {
  const latest = thread?.turns.at(-1)
  if (!latest) return false
  const cause = unwrapFailureCause(error)
  if (cause === '') return false
  return latest.items.some(
    (item) => item.kind === 'note' && item.tone === 'danger' && unwrapFailureCause(item.text) === cause,
  )
}

export function threadFooter(status: RunStatus, error?: string, thread?: ThreadState): ThreadFooter {
  // Every other status is the header's to say: a closed or live session gets no footer line.
  if (status !== 'failed' || error === undefined || error === '' || threadCoversFailure(thread, error)) return null
  return { label: `Session failed — ${error}` }
}

// ---- the fold -----------------------------------------------------------------------------

/** The engine's turn-end markers (`HSQ:DONE`, `HSQ:MONITORING` from #490) plus the in-band
 *  task-reference marker lines (`HSQ:PR=` / `HSQ:ISSUE=` / `HSQ:TITLE=`, spec
 *  2026-07-18-task-ref-markers). v1 `text` lines arrive pre-stripped by the server; v2 message
 *  items carry the raw text, so display strips them here. Named `stripDoneMarker` for
 *  continuity — it now strips every protocol marker. Also reads historical CEZ markers. Mirrors `stripTaskMarkers` in
 *  `src/runs/task-markers.ts`.
 *
 *  `stripAsk` gates the `HSQ:ASK` strip on the turn actually holding an ask card (#473): the
 *  card is the only other place the questions exist, so a marker whose card never materialized
 *  (invalid payload, or the session died before turn-end) must stay visible as raw text — the
 *  user can still read the question and answer via the composer. Hiding it would delete the
 *  question from the thread entirely. */
function stripDoneMarker(text: string, stripAsk: boolean): string {
  let trailing = text
    .replace(/\s*(?:HSQ|CEZ):DONE\s*$/, '')
    .replace(/\s*(?:HSQ|CEZ):MONITORING\s*$/, '')
  if (stripAsk) {
    const trimmed = trailing.trimEnd()
    const lineStart = trimmed.lastIndexOf('\n') + 1
    if (/^(?:HSQ|CEZ):ASK[ \t]+.+$/.test(trimmed.slice(lineStart))) {
      trailing = trimmed.slice(0, lineStart).trimEnd()
    }
  }
  if (!trailing.includes('HSQ:') && !trailing.includes('CEZ:')) return trailing
  return trailing
    .split('\n')
    .filter((line) => !/^(?:HSQ|CEZ):(?:PR=\d+|ISSUE=\d+|TITLE=.+)\s*$/.test(line))
    .join('\n')
}

/** A trailing line that is still becoming a protocol marker: `H`, `HS`, `HSQ`, a cut `HSQ:DONE`, `HSQ:PR=4`. */
const PARTIAL_MARKER_LINE = /\s*(?:^|\n)(?:H(?:S(?:Q(?::.*)?)?)?|C(?:E(?:Z(?::.*)?)?)?)$/
/** An inline turn-end marker still arriving after prose: a cut `HSQ:DONE` after `… done.`. */
const PARTIAL_INLINE_MARKER = /[ \t]+(?:HSQ|CEZ)(?::[A-Z]*)?$/

/** Hide a half-streamed marker on an open message, so it does not flash before its strip. */
function stripPartialMarkerTail(text: string): string {
  return text.replace(PARTIAL_MARKER_LINE, '').replace(PARTIAL_INLINE_MARKER, '')
}

/**
 * Repair for legacy per-delta transcripts: codex/opencode runs recorded before the runners
 * coalesced v1 `text` per item persisted one `text` line PER STREAMING TOKEN, so the fold
 * synthesized one message per token ("github" / ".com" / "merc" / "ato" …, each its own
 * paragraph) and the exact-match dedup never fired — no single token equals the v2 message.
 * The tokens ARE the v2 message, just cut up: a run of consecutive v1 messages whose
 * concatenation reassembles a v2 message of the turn (or all of them in order, when v1 tool
 * suppression made several messages adjacent) is dropped as a whole; the v2 twin renders.
 * The comparison ignores whitespace — the server dropped whitespace-only deltas at persist
 * time — and strips markers on the CONCATENATION, catching `HSQ:DONE` split across tokens,
 * which per-event stripping let through. A run that reassembles nothing is kept untouched.
 */
interface OpenV2Message {
  norm: string
  firstSeq: number
}

/** A v1 run continues an open v2 message when one text is a prefix of the other. An open
 *  message that is still empty owns the v1 prose that arrived after it started. */
function continuesOpenMessage(open: readonly OpenV2Message[], runNorm: string, firstSeq: number): boolean {
  if (runNorm === '') return false
  return open.some((v2) =>
    v2.norm === '' ? firstSeq > v2.firstSeq : v2.norm.startsWith(runNorm) || runNorm.startsWith(v2.norm),
  )
}

function dropLegacyDeltaRuns(draft: DraftTurn, live: boolean): void {
  // Marker-insensitive comparison (stripAsk: true): the v1 side may or may not carry the
  // marker depending on server-side validation, so equality must ignore it either way.
  const norm = (text: string) => stripDoneMarker(text, true).replace(/\s+/g, '')
  const v2Norms = new Set<string>()
  const inOrder: string[] = []
  // Only a message still streaming on the live turn may match by prefix: v1 and v2 run ahead
  // of each other there. Completed prose matches exactly, so v1-only prose stays visible.
  const open: OpenV2Message[] = []
  for (const { origin, entry, firstSeq, streaming } of draft.entries) {
    if (origin === 'v2' && entry.kind === 'message') {
      const n = norm(entry.text)
      v2Norms.add(n)
      inOrder.push(n)
      if (live && streaming === true) open.push({ norm: n, firstSeq })
    }
  }
  if (inOrder.length === 0) return
  v2Norms.add(inOrder.join(''))
  const kept: DraftEntry[] = []
  let run: { entries: DraftEntry[]; texts: string[] } = { entries: [], texts: [] }
  const flushRun = () => {
    if (run.entries.length === 0) return
    // Single entries already had their chance in the exact-match filter above — only a
    // genuine run (≥2 fragments) is a delta artifact worth reassembling.
    const runNorm = norm(run.texts.join(''))
    const first = run.entries[0]
    const exact = run.entries.length >= 2 && v2Norms.has(runNorm)
    if (first && (exact || continuesOpenMessage(open, runNorm, first.firstSeq))) {
      run = { entries: [], texts: [] }
      return
    }
    kept.push(...run.entries)
    run = { entries: [], texts: [] }
  }
  for (const e of draft.entries) {
    if (e.origin === 'v1' && e.entry.kind === 'message') {
      run.entries.push(e)
      run.texts.push(e.entry.text)
    } else {
      flushRun()
      kept.push(e)
    }
  }
  flushRun()
  draft.entries = kept
}

/** Deduplicate v1 prose only when this turn contains a matching v2 message. Compare
 *  marker-stripped, trimmed text; unmatched v1-only prose must remain visible. */
function dropTwinnedV1Messages(draft: DraftTurn, live: boolean): void {
  // Avoid normalizing the entire streaming reply on every frame of a v2-only turn.
  if (!draft.entries.some((e) => e.origin === 'v1' && e.entry.kind === 'message')) return
  const v2Texts = new Set<string>()
  for (const { origin, entry } of draft.entries) {
    // stripAsk: true — dedup equality must ignore the marker on both sides (see norm()).
    if (origin === 'v2' && entry.kind === 'message') v2Texts.add(stripDoneMarker(entry.text, true).trim())
  }
  if (v2Texts.size === 0) return
  draft.entries = draft.entries.filter(
    (e) =>
      !(e.origin === 'v1' && e.entry.kind === 'message' && v2Texts.has(stripDoneMarker(e.entry.text, true).trim())),
  )
  dropLegacyDeltaRuns(draft, live)
}

/** Fold assistant prose whose entire body echoes a fatal failure in the same turn (hearsay-tools/squawk#4018). */
function foldDuplicateFailureMessages(draft: DraftTurn): void {
  const fatalFailures = draft.failures?.filter((failure) => failure.fatal && failure.cause !== '')
  if (!fatalFailures || fatalFailures.length === 0) return
  const byCause = new Map<string, DraftFailure>()
  for (const failure of fatalFailures) byCause.set(failure.cause, failure)
  draft.entries = draft.entries.filter((item) => {
    if (item.entry.kind !== 'message' || item.entry.role !== 'assistant') return true
    const trimmed = stripDoneMarker(item.entry.text, true).trim()
    if (trimmed === '') return true
    const failure = byCause.get(normalizeFailureCause(trimmed))
    if (!failure) return true
    failure.draft.firstSeq = Math.min(failure.draft.firstSeq, item.firstSeq)
    failure.draft.lastSeq = Math.max(failure.draft.lastSeq, item.lastSeq)
    addFailureDetail(failure, 'assistant', trimmed)
    return false
  })
}

/** The adapter identifies which submission expanded. Display text can include context,
 * attachment notes or native trimming, so it must never decide whether an input is an echo. */
function dropHumanInputEchoes(draft: DraftTurn): void {
  if (draft.userMessage) draft.entries = draft.entries.filter(({ entry }) => !isSkillInputEcho(entry, 'human'))
}

function isPendingConversationRequest(entry: ThreadConversationMessage): boolean {
  if (entry.messageKind !== 'request' || entry.outcome !== undefined) return false
  if (entry.delivery === 'not-delivered') return false
  return entry.state === undefined || entry.state === 'accepted'
}

/** Snapshot a mutable fold entry so finished turns stay immutable across later live frames. */
function snapshotDraftEntry(entry: ThreadEntry): ThreadEntry {
  if (entry.kind === 'conversation') {
    return isPendingConversationRequest(entry)
      ? { ...entry, outcome: { status: 'pending' } }
      : { ...entry }
  }
  if (entry.kind === 'note' && entry.details !== undefined) {
    return { ...entry, details: [...entry.details] }
  }
  return { ...entry }
}

/** Assistant prose as the view reads it: markers stripped, and an open message on the live
 *  turn flagged `streaming` with any half-written trailing marker hidden. */
function assistantView(draft: DraftEntry, stripAsk: boolean, live: boolean): ThreadEntry {
  const { entry } = draft
  if (entry.kind !== 'message' || entry.role !== 'assistant') return entry
  const text = stripDoneMarker(entry.text, stripAsk)
  if (!(live && draft.streaming === true)) return { ...entry, text }
  return { ...entry, text: stripPartialMarkerTail(text), streaming: true }
}

/** A draft turn as the view reads it, with protocol markers stripped from assistant prose. */
function finishTurn(
  draft: DraftTurn,
  provisionalAsk: boolean,
  askSnapshots: ReadonlyMap<ThreadAsk, ThreadAsk>,
): ThreadTurn {
  // The ask card renders the questions, so only then is the marker redundant (#473).
  const stripAsk = provisionalAsk || draft.entries.some(({ entry }) => entry.kind === 'ask')
  const rawAsk = draft.userMessage?.ask
  const resolvedAsk = rawAsk === undefined ? undefined : (askSnapshots.get(rawAsk) ?? { ...rawAsk })
  const userMessage = draft.userMessage === undefined
    ? undefined
    : {
        ...draft.userMessage,
        ...(resolvedAsk !== undefined ? { ask: resolvedAsk } : {}),
      }
  return {
    id: draft.id,
    ...(draft.turnId !== undefined ? { turnId: draft.turnId } : {}),
    ...(userMessage !== undefined ? { userMessage } : {}),
    ...(draft.startedAt !== undefined ? { startedAt: draft.startedAt } : {}),
    ...(draft.planEntries !== undefined ? { planEntries: draft.planEntries } : {}),
    ...(draft.completed !== undefined ? { completed: draft.completed } : {}),
    items: draft.entries.map((entry) => assistantView(entry, stripAsk, provisionalAsk)),
    itemSeqs: itemSeqsOf(draft.entries),
  }
}

function itemSeqsOf(entries: DraftEntry[]): Map<string, ItemSeqs> {
  const seqs = new Map<string, ItemSeqs>()
  for (const { entry, firstSeq, lastSeq } of entries) {
    if (!seqs.has(entry.id)) seqs.set(entry.id, { first: firstSeq, last: lastSeq })
  }
  return seqs
}

function cloneWorkingDraft(draft: DraftTurn): {
  working: DraftTurn
  turnAskSnapshots: Map<ThreadAsk, ThreadAsk>
} {
  const entryMap = new Map<DraftEntry, DraftEntry>()
  const turnAskSnapshots = new Map<ThreadAsk, ThreadAsk>()
  const entries = draft.entries.map((item) => {
    const snapshot = snapshotDraftEntry(item.entry)
    if (item.entry.kind === 'ask' && snapshot.kind === 'ask') {
      turnAskSnapshots.set(item.entry, snapshot)
    }
    const copy: DraftEntry = { ...item, entry: snapshot }
    entryMap.set(item, copy)
    return copy
  })
  const failures = draft.failures?.map((failure) => ({
    ...failure,
    draft: entryMap.get(failure.draft) ?? failure.draft,
  }))
  return {
    working: {
      ...draft,
      entries,
      ...(failures !== undefined ? { failures } : {}),
    },
    turnAskSnapshots,
  }
}

/** Mark crossings on the final snapshot only. A second receipt can restore the send
 * order, so a temporary crossing must not survive on the mutable fold. */
function markConversationCrossings(entries: DraftEntry[]): void {
  if (!entries.some(({ entry }) => entry.kind === 'conversation' && entry.deliveredAt)) return
  let latest = -Infinity
  let latestSeq = -Infinity
  for (const { entry, firstAt, firstSeq } of entries) {
    const original = Date.parse((entry.kind === 'conversation' ? entry.createdAt : firstAt) ?? '')
    if (!Number.isFinite(original)) continue
    if (original > latest || (original === latest && firstSeq > latestSeq)) {
      latest = original
      latestSeq = firstSeq
    } else if (entry.kind === 'conversation' && placementReceipt(entry)) {
      entry.moved = true
    }
  }
}

function finalizeDraftTurn(
  draft: DraftTurn,
  provisionalAsk: boolean,
  askSnapshots: Map<ThreadAsk, ThreadAsk>,
): ThreadTurn {
  const cached = draft.finished
  if (cached && cached.version === draft.version && cached.provisionalAsk === provisionalAsk) {
    for (const [raw, snap] of cached.askSnapshots) askSnapshots.set(raw, snap)
    return cached.turn
  }
  const { working, turnAskSnapshots } = cloneWorkingDraft(draft)
  if (working.v2Items) dropTwinnedV1Messages(working, provisionalAsk)
  foldDuplicateFailureMessages(working)
  dropHumanInputEchoes(working)
  markConversationCrossings(working.entries)
  for (const [raw, snap] of turnAskSnapshots) askSnapshots.set(raw, snap)
  const turn = finishTurn(working, provisionalAsk, askSnapshots)
  draft.finished = { version: draft.version, provisionalAsk, turn, askSnapshots: turnAskSnapshots }
  return turn
}

/** Project a live `FoldState` into an immutable `ThreadState`, reusing cached finished turns. */
function buildThreadState(fold: FoldState, options: ThreadReduceOptions = {}): ThreadState {
  const lastIndex = fold.turns.length - 1
  const askSnapshots = new Map<ThreadAsk, ThreadAsk>()
  return {
    // A completed v2 assistant item lands before the v1 turn-end handler can
    // parse the marker and emit ask.requested. Hide that provisional transport
    // block only on the live latest turn. Once the run leaves `running`, a
    // hard-invalid marker returns as readable fallback (#671).
    turns: fold.turns.map((draft, index) => finalizeDraftTurn(draft, options.activeTurn === true && index === lastIndex, askSnapshots)),
    ...(fold.sessionEnded !== undefined ? { sessionEnded: fold.sessionEnded } : {}),
  }
}

export function reduceThread(events: RunEvent[], options: ThreadReduceOptions = {}): ThreadState {
  if (options.fold) return buildThreadState(options.fold, options)
  const fold = createFoldState()
  for (const event of events) applyThreadEvent(fold, event)
  return buildThreadState(fold, options)
}
