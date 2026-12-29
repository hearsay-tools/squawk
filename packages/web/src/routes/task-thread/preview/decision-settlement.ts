import { useContext, useEffect } from 'react'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { useQueryScope } from '@/api/project-scope-context'
import { ThreadWrites } from '@/components/thread-card-writes'
import { standaloneAskTabId } from '@/lib/card-dock-state'
import { freshDecisionRun } from '@/lib/fresh-decision-run'
import type { ThreadAsk } from '../thread-state'
import { DecisionPane, decisions } from './decision-pane'

/** Session sees transcript-only asks as well as detail. Never judge a missing card from a list,
 * an in-flight write or an older read. Each new detail signal gets at most one confirmation. */
export function useDecisionSettlement(run: ApiRun, ask: ThreadAsk | undefined, loading: boolean) {
  const pane = useContext(DecisionPane)
  const writes = useContext(ThreadWrites)
  const projectId = useQueryScope()
  const pinned = ask && (ask.askSeq === undefined ? standaloneAskTabId(ask) : `ask:${ask.askSeq}`)
  const { visit, close, revision } = pane ?? {}
  const { inFlight, accepted } = writes ?? {}
  useEffect(() => {
    if (!visit || !close || !accepted || !inFlight) return
    const { pending, settled } = decisions(run, accepted, pinned)
    for (const key of pending) visit.pending.add(key)
    for (const key of settled) visit.pending.delete(key)
    if (pending.size || loading || Object.keys(inFlight).length) return
    if (!visit.pending.size && settled.size) return close()
    let current = true
    void freshDecisionRun({ projectId, runId: run.id }).then(task => {
      if (!current || task === undefined) return
      if (!task || !decisions(task, accepted).pending.size) close()
    })
    return () => { current = false }
  }, [visit, run, revision, pinned, loading, inFlight, accepted, projectId, close])
}
