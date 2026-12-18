import type { RunEvent } from '@open-mercato/cezar-api-client'

import { applyThreadEvent } from './thread-fold-reducers'
import { createFoldState, type FoldState } from './thread-fold-state'
import { reduceThread, type ThreadState } from './thread-state'

type Reduced = { active?: ThreadState; idle?: ThreadState }

const reduced = new WeakMap<readonly RunEvent[], Reduced>()

interface IncrementalSession {
  events: readonly RunEvent[]
  fold: FoldState
}

const MAX_INCREMENTAL_SESSIONS = 8
const incrementalSessions: IncrementalSession[] = []

function isStrictPrefix(prefix: readonly RunEvent[], next: readonly RunEvent[]): boolean {
  const length = prefix.length
  if (length === 0 || next.length < length) return false
  if (next[0] !== prefix[0] || next[length - 1] !== prefix[length - 1]) return false
  for (let index = 1; index < length - 1; index += 1) {
    if (next[index] !== prefix[index]) return false
  }
  return true
}

function foldIncrementally(events: readonly RunEvent[]): FoldState {
  if (events.length === 0) return createFoldState()
  let bestIndex = -1
  for (let index = incrementalSessions.length - 1; index >= 0; index -= 1) {
    const candidate = incrementalSessions[index]!
    if (!isStrictPrefix(candidate.events, events)) continue
    if (bestIndex === -1 || candidate.events.length > incrementalSessions[bestIndex]!.events.length) {
      bestIndex = index
    }
  }
  if (bestIndex >= 0) {
    const [session] = incrementalSessions.splice(bestIndex, 1)
    const start = session!.events.length
    for (let index = start; index < events.length; index += 1) {
      applyThreadEvent(session!.fold, events[index]!)
    }
    session!.events = events
    incrementalSessions.push(session!)
    return session!.fold
  }
  const fold = createFoldState()
  for (const event of events) applyThreadEvent(fold, event)
  incrementalSessions.push({ events, fold })
  if (incrementalSessions.length > MAX_INCREMENTAL_SESSIONS) incrementalSessions.shift()
  return fold
}

/**
 * `reduceThread` once per events array and `activeTurn` (hearsay-tools/squawk#4794). Every reader
 * of the task layout's shared history gets the same arrays, so Session, Activity, the header's
 * Activity control and the preview hooks share one reduction per history change. Appended live
 * frames extend the matching fold incrementally and reuse finished `ThreadTurn` objects so past
 * turns keep object identity across streaming frames.
 */
export function reduceThreadOnce(events: RunEvent[], activeTurn: boolean): ThreadState {
  let entry = reduced.get(events)
  if (entry === undefined) {
    entry = {}
    reduced.set(events, entry)
  }
  const key = activeTurn ? 'active' : 'idle'
  if (entry[key] !== undefined) return entry[key]
  const fold = foldIncrementally(events)
  return (entry[key] = reduceThread(events, { activeTurn, fold }))
}
