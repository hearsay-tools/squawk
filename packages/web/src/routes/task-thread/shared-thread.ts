import type { RunEvent } from '@open-mercato/cezar-api-client'

import { reduceThread, type ThreadState } from './thread-state'

type Reduced = { active?: ThreadState; idle?: ThreadState }

const reduced = new WeakMap<readonly RunEvent[], Reduced>()

/**
 * `reduceThread` once per events array and `activeTurn` (hearsay-tools/squawk#4794). Every reader
 * of the task layout's shared history gets the same arrays, so Session, Activity, the header's
 * Activity control and the preview hooks share one reduction per history change. An array no
 * reader holds any more drops its entry with it.
 */
export function reduceThreadOnce(events: RunEvent[], activeTurn: boolean): ThreadState {
  let entry = reduced.get(events)
  if (entry === undefined) {
    entry = {}
    reduced.set(events, entry)
  }
  const key = activeTurn ? 'active' : 'idle'
  return entry[key] ??= reduceThread(events, { activeTurn })
}
