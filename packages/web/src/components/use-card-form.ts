import { useCallback, useEffect, useMemo, useState } from 'react'
import type { CardField, SupervisorCard } from '@open-mercato/cezar-api-client'
import type { useDecisionDraft } from '@/lib/decision-drafts'
import { cardFormValues, type CardFieldEdit } from '@/lib/supervisor-cards'
import type { CardValueAuthor } from './card-views'
import type { EnginePick } from './engine-pills'

/** Only Tower supplies a page draft. Dock and tab edits stay local to the mounted task. */
export function useCardForm(runId: string, clearChanged: (id: string) => void, tower?: ReturnType<typeof useDecisionDraft>) {
  const [edits, setEdits] = useState<Record<string, Record<string, CardFieldEdit>>>({})
  const [enginePicks, setEnginePicks] = useState<Record<string, EnginePick>>({})
  useEffect(() => {
    setEdits({})
    setEnginePicks({})
  }, [runId])

  const setEnginePick = useCallback((key: string, next: EnginePick) => {
    clearChanged(key.slice(0, key.indexOf(':')))
    if (tower) tower.update(prev => ({ ...prev, edited: true, picks: { ...prev.picks, [key]: next } }))
    else setEnginePicks((prev) => ({ ...prev, [key]: next }))
  }, [clearChanged, tower])
  const engineDraftStore = useMemo(
    () => ({ picks: tower?.draft.picks ?? enginePicks, setPick: setEnginePick }),
    [enginePicks, setEnginePick, tower],
  )

  const getValues = (card: SupervisorCard, fields: readonly CardField[]) => cardFormValues(fields, tower?.draft.edits ?? edits[card.id])
  const setFieldValue = (card: SupervisorCard, field: CardField, value: unknown, by: CardValueAuthor = 'person') => {
    // An engine field also reports what its pills resolved to; the person's own pick is `setEnginePick`.
    const personal = by === 'person' && field.type !== 'engine'
    if (personal) clearChanged(card.id)
    if (tower) tower.update(prev => ({
      ...prev, edited: prev.edited || personal, edits: { ...prev.edits, [field.id]: { field, value } },
    }))
    else setEdits((prev) => ({
      ...prev,
      [card.id]: { ...prev[card.id], [field.id]: { field, value } },
    }))
  }

  return { engineDraftStore, getValues, setFieldValue }
}
