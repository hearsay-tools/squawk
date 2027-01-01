import type { PluginOperation, PluginOperationRequest, PluginReview } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { isReview, subjectOf, type LostCause, type PluginSubject } from './operation-text'

/**
 * What this tab knows about the one plugin operation of the server (spec
 * 2026-12-25-plugin-marketplace § Child process). The server keeps the operation in memory, so a
 * restart loses it, and the next operation of any tab replaces it.
 */
export interface ChangesState {
  /** The last answer of the server. Undefined before the first one. */
  readonly operation: PluginOperation | null | undefined
  /** The last operation that this tab started or saw run. The page shows the end of no other one. */
  readonly watched: { readonly id: string; readonly subject: PluginSubject; readonly mine: boolean; readonly ended: boolean } | null
  readonly lost: { readonly cause: LostCause; readonly subject: PluginSubject } | null
  readonly flow: ReviewFlow | null
}

/** A finished review with the request that it answers. */
export type FinishedReview = Extract<PluginOperation, { state: 'succeeded' }> & { readonly result: { readonly kind: 'review'; readonly review: PluginReview } }

/** The review of this tab and the change that follows it. */
export interface ReviewFlow {
  readonly subject: PluginSubject
  /** The operation of this step. Null until the server accepted it. */
  readonly id: string | null
  readonly open: boolean
  /** Its last state. It stays when another operation replaces it on the server. */
  readonly operation: PluginOperation | null
  /** The review that the running change installs. */
  readonly review: FinishedReview | null
  /** Why the server did not start the step. A refused install or update goes back to its finished review. */
  readonly refusal: string | null
  /** Set when the page lost the step before its end. */
  readonly gone: LostCause | null
}

export type ChangesEvent =
  | { readonly type: 'requested'; readonly request: PluginOperationRequest }
  | { readonly type: 'started'; readonly operation: PluginOperation }
  | { readonly type: 'refused'; readonly text: string }
  | { readonly type: 'answered'; readonly operation: PluginOperation | null }
  | { readonly type: 'opened' }
  | { readonly type: 'closed' }
  /** The page closed the dialog, not the person. */
  | { readonly type: 'hidden' }

export type EndedOperation = Exclude<PluginOperation, { state: 'running' }>
export const hasEnded = (operation: PluginOperation | null): operation is EndedOperation => operation !== null && operation.state !== 'running'

export function finishedReview(operation: PluginOperation | null): FinishedReview | null {
  return operation?.state === 'succeeded' && operation.result.kind === 'review' ? operation as FinishedReview : null
}

/** The only place that builds a change with a digest: source, id, name and digest come from one review. */
export function changeRequest({ request, result: { review } }: FinishedReview): PluginOperationRequest {
  if (request.action === 'review-install') {
    return { action: 'install', source: request.source, ...(request.name === undefined ? {} : { name: request.name }), expectDigest: review.digest }
  }
  if (request.action === 'review-update') return { ...request, action: 'update', expectDigest: review.digest }
  throw new Error(`${request.action} is not a review`)
}

/** A new review of the same source or plugin. `name` chooses another ID. */
export function reviewRequest(subject: PluginSubject, name?: string): PluginOperationRequest {
  if ('id' in subject) return { ...subject, action: 'review-update' }
  const chosen = name ?? subject.name
  return { action: 'review-install', source: subject.source, ...(chosen === undefined ? {} : { name: chosen }) }
}

export function reduceChanges(state: ChangesState, event: ChangesEvent): ChangesState {
  const { flow } = state
  switch (event.type) {
    case 'requested': return { ...state, flow: requestedFlow(flow, subjectOf(event.request)) }
    case 'started': {
      const { operation } = event
      const watched = { id: operation.id, subject: subjectOf(operation.request), mine: true, ended: false }
      return answered({ ...state, watched, flow: flow && flow.id === null ? { ...flow, id: operation.id } : flow }, operation)
    }
    case 'refused': return { ...state, flow: flow?.id === null ? refusedFlow(flow, event.text) : flow }
    case 'answered': return answered(state, event.operation)
    case 'opened': return { ...state, flow: flow && { ...flow, open: true } }
    case 'hidden': return { ...state, flow: flow && { ...flow, open: false } }
    case 'closed': return { ...state, flow: flow && isPending(flow) ? { ...flow, open: false } : null }
  }
}

/** Whether the step has no end yet, so the page still follows it after the dialog closes. */
export function isPending({ refusal, gone, operation }: ReviewFlow): boolean {
  return refusal === null && gone === null && !hasEnded(operation)
}

function refusedFlow(flow: ReviewFlow, refusal: string): ReviewFlow | null {
  const { review } = flow
  if (review) return { ...flow, subject: subjectOf(review.request), id: review.id, operation: review, review: null, refusal }
  return flow.open ? { ...flow, refusal } : null
}

function requestedFlow(flow: ReviewFlow | null, subject: PluginSubject): ReviewFlow | null {
  if (subject.action === 'remove') return flow?.id === null ? null : flow
  return { subject, id: null, open: true, operation: null, review: isReview(subject) ? null : finishedReview(flow?.operation ?? null), refusal: null, gone: null }
}

const lostCause = (operation: PluginOperation | null): LostCause => operation === null ? 'restart' : 'replaced'

function answered(state: ChangesState, operation: PluginOperation | null): ChangesState {
  return { operation, ...watch(state, operation), flow: follow(state.flow, operation) }
}

function watch({ watched, lost, operation: before }: ChangesState, operation: PluginOperation | null): Pick<ChangesState, 'watched' | 'lost'> {
  if (operation?.state === 'running') {
    return { lost: null, watched: watched?.id === operation.id ? watched : { id: operation.id, subject: subjectOf(operation.request), mine: false, ended: false } }
  }
  if (watched && operation?.id === watched.id) return { lost: null, watched: { ...watched, ended: true } }
  if (watched && !watched.ended) return { lost: { cause: lostCause(operation), subject: watched.subject }, watched: null }
  return { watched, lost: operation !== null && operation.id !== before?.id ? null : lost }
}

/** Whether the plugin of an update is gone, so its review has nothing left to update. */
const removes = (operation: PluginOperation | null, subject: PluginSubject): boolean =>
  operation?.state === 'succeeded' && operation.result.kind === 'removed' && 'id' in subject && operation.result.id === subject.id

function follow(flow: ReviewFlow | null, operation: PluginOperation | null): ReviewFlow | null {
  if (!flow || flow.id === null) return flow
  if (operation?.id === flow.id) {
    // The status line tells the end of a change that worked.
    return operation.state === 'succeeded' && !isReview(flow.subject) ? null : { ...flow, operation }
  }
  if (hasEnded(flow.operation)) return removes(operation, flow.subject) ? null : flow
  return flow.open ? { ...flow, gone: lostCause(operation) } : null
}

const STORAGE_KEY = 'hsq:plugin-changes'

type Saved = { readonly watched: ChangesState['watched']; readonly flow: Pick<ReviewFlow, 'subject' | 'id' | 'open'> | null }

/** Kept for a reload of this tab. The digest is not in it: it comes from the operation of the server. */
export function saveChanges({ watched, flow }: ChangesState): void {
  const saved: Saved = { watched, flow: flow?.id && !flow.gone ? { subject: flow.subject, id: flow.id, open: flow.open } : null }
  try {
    if (saved.watched || saved.flow) sessionStorage.setItem(STORAGE_KEY, JSON.stringify(saved))
    else sessionStorage.removeItem(STORAGE_KEY)
  } catch { /* no storage: a reload forgets which operation this tab started */ }
}

export function loadChanges(): ChangesState {
  const { watched, flow } = readSaved()
  return {
    operation: undefined, lost: null, watched,
    flow: flow && { ...flow, operation: null, review: null, refusal: null, gone: null },
  }
}

function readSaved(): Saved {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? 'null') as Saved | null
    if (saved) return saved
  } catch { /* no storage, or not our value */ }
  return { watched: null, flow: null }
}
