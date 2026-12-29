import type { ApiRun, CardField, SupervisorCard } from '@open-mercato/cezar-api-client'
import type { useDecisionDraft } from '@/lib/decision-drafts'
import { cardFormValues, initialCardValues } from '@/lib/supervisor-cards'
import { useThreadCardDrafts, type CustomChoice } from '@/lib/thread-card-drafts'
import type { CardValueAuthor } from './card-views'
import type { EnginePick } from './engine-pills'

function cardId(key: string) {
  return key.slice(0, key.indexOf(':'))
}

/** Tower and the thread have independent drafts. A quick action in Tower reads neither. */
export function useCardForm({ run, projectId, hostId, thread, clearChanged, tower }: {
  run: ApiRun
  projectId: string | undefined
  hostId: string | undefined
  thread: boolean
  clearChanged: (id: string) => void
  tower: ReturnType<typeof useDecisionDraft> | undefined
}) {
  const drafts = useThreadCardDrafts(run, thread, projectId, hostId)
  const picks: Record<string, EnginePick> = {}
  for (const form of Object.values(drafts.forms ?? {})) Object.assign(picks, form.picks)
  const custom = thread ? {
    read: (key: string) => drafts.forms?.[cardId(key)]?.custom[key],
    write: (key: string, choice: CustomChoice) => drafts.update(cardId(key), prev => ({ ...prev, custom: { ...prev.custom, [key]: choice } })),
  } : undefined
  function setPick(key: string, next: EnginePick) {
    const id = cardId(key)
    clearChanged(id)
    if (tower) tower.update(prev => ({ ...prev, edited: true, picks: { ...prev.picks, [key]: next } }))
    else drafts.update(id, prev => ({ ...prev, picks: { ...prev.picks, [key]: next } }))
  }
  const getValues = (card: SupervisorCard, fields: readonly CardField[]) =>
    cardFormValues(fields, tower?.draft.edits ?? drafts.forms?.[card.id]?.edits)
  const setFieldValue = (card: SupervisorCard, field: CardField, value: unknown, by: CardValueAuthor = 'person') => {
    // An engine field also reports what its pills resolved to; the person's own pick is `setPick`.
    const personal = by === 'person' && field.type !== 'engine'
    if (personal) clearChanged(card.id)
    const dirty = personal && JSON.stringify(value) !== JSON.stringify(initialCardValues([field])[field.id])
    const edit = { [field.id]: { field, value, dirty } }
    if (tower) tower.update(prev => ({ ...prev, edited: prev.edited || personal, edits: { ...prev.edits, ...edit } }))
    else drafts.update(card.id, prev => ({ ...prev, edits: { ...prev.edits, ...edit } }))
  }
  return { engineDraftStore: { picks: tower?.draft.picks ?? picks, setPick, custom }, getValues, setFieldValue, clearDraft: tower?.clear ?? drafts.clear }
}
