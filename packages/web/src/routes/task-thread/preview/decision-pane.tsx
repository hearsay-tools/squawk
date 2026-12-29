import { createContext } from 'react'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { isOpenCardPhase } from '@open-mercato/cezar-api-client/contract/cards'
import { questionWaits } from '@open-mercato/cezar-api-client/contract/waits'
import { useDecisionTarget, type Evidence } from './decision-target'
import { useDecisionHistory } from './decision-history'

/** Keep the identities, not a count. A stale page may omit one open card while another settles. */
export function decisions(run: ApiRun, accepted: ReadonlySet<string>, pinned?: string) {
  const pending = new Set<string>()
  const settled = new Set(accepted)
  for (const card of run.cards ?? []) {
    const open = isOpenCardPhase(card.phase)
    if (open && !accepted.has(card.id)) pending.add(card.id)
    else {
      settled.add(card.id)
      if (card.kind === 'question') settled.add(`ask:${String(card.payload.askSeq)}`)
    }
  }
  for (const wait of run.waits ?? []) {
    if (wait.kind !== 'human' || !questionWaits({ waits: [wait] })) continue
    const key = `ask:${wait.askSeq}`
    if (!settled.has(key)) pending.add(key)
  }
  if (pinned && !settled.has(pinned)) pending.add(pinned)
  return { pending, settled }
}

export const DecisionPane = createContext<ReturnType<typeof useDecisionPane> | null>(null)

export function useDecisionPane(session: string, wide: boolean, saved: boolean, run: ApiRun | undefined, revision: number) {
  const history = useDecisionHistory(session, wide, saved)
  const { target, go, revealed } = useDecisionTarget()
  function open(next: Evidence) {
    if (wide && run) go(next, () => history.open(next.to, decisions(run, new Set()).pending))
  }
  const state = history.expired ? 'expired' as const : history.visit ? 'live' as const : undefined
  return { ...history, state, open, wide, revision, session, target, go, revealed }
}
