import type { ApiRun } from '@open-mercato/cezar-api-client'
import { isOpenCardPhase, openCardCountOf, type CardField, type CardUiDescriptor, type SupervisorCard } from '@open-mercato/cezar-api-client/contract/cards'
import { cardFieldsOf } from '@/lib/supervisor-cards'
import type { ThreadAsk } from '@/routes/task-thread/thread-state'
import { fieldsView } from './fields-view'
import { questionView } from './question-view'
import type { CardViewDefinition, CardViewHost } from './types'

/** Static first-party cockpit view registry (`.ai/specs/2026-12-09-supervisor-card-views.md` §2). */
export const CARD_VIEWS: Readonly<Record<string, CardViewDefinition<unknown>>> = {
  fields: fieldsView as CardViewDefinition<unknown>,
  question: questionView as CardViewDefinition<unknown>,
}

export interface ResolvedCardView {
  view: CardViewDefinition<unknown>
  viewProps: unknown
}

/**
 * Resolve the view that draws `card`. Falls back to `fields` when `ui.view` is absent,
 * its id is unknown, its `props` fail the view's `propsSchema`, or the view cannot render
 * with the current `host` data.
 */
export function cardViewFor(
  card: SupervisorCard,
  ui: CardUiDescriptor | undefined,
  host?: CardViewHost | undefined,
): ResolvedCardView {
  const requested = ui?.view
  if (!requested || !Object.hasOwn(CARD_VIEWS, requested.id)) {
    return { view: fieldsView as CardViewDefinition<unknown>, viewProps: {} }
  }
  const candidate = CARD_VIEWS[requested.id]!
  const parsed = candidate.propsSchema.safeParse(requested.props ?? {})
  if (!parsed.success) {
    return { view: fieldsView as CardViewDefinition<unknown>, viewProps: {} }
  }
  if (candidate.canRender && !candidate.canRender(card, host)) {
    return { view: fieldsView as CardViewDefinition<unknown>, viewProps: {} }
  }
  return { view: candidate, viewProps: parsed.data }
}

/** Resolve declarative fields from `ui` / `payload.fields`, falling back to view-provided defaults. */
export function resolveCardFields(
  card: SupervisorCard,
  ui: CardUiDescriptor | undefined,
): CardField[] {
  const direct = cardFieldsOf(card, ui)
  if (direct.length > 0 || ui !== undefined) return direct
  for (const view of Object.values(CARD_VIEWS)) {
    const fallback = view.fallbackFields?.(card)
    if (fallback && fallback.length > 0) return fallback
  }
  return []
}

/** True when any open card in `cards` already represents the surface's pending `ask`. */
export function hasCardCoveringHostAsk(
  cards: readonly SupervisorCard[] | undefined,
  ask: ThreadAsk | undefined,
): boolean {
  if (!ask || !cards?.length) return false
  return cards.some((card) => {
    if (!isOpenCardPhase(card.phase)) return false
    return Object.values(CARD_VIEWS).some((view) => view.coversHostAsk?.(card, ask) === true)
  })
}

/** True when the surface draws `AskCard` (via the `question` view or standalone fallback) for `host.ask`. */
export function hostAskUsesAskCard(
  run: Pick<ApiRun, 'cards' | 'cardUis'>,
  host: CardViewHost | undefined,
): boolean {
  const ask = host?.ask
  if (!ask) return false
  if (!hasCardCoveringHostAsk(run.cards, ask)) return true
  return (run.cards ?? []).some(
    (card) => isOpenCardPhase(card.phase) && cardViewFor(card, run.cardUis?.[card.id], host).view.id === questionView.id,
  )
}

/** True when the ask's `AskCard` sits alone at the bottom of the thread dock and can join the reply composer border. */
export function canJoinAskCardToComposer(
  run: Pick<ApiRun, 'cards' | 'cardUis'>,
  host: CardViewHost | undefined,
): boolean {
  const ask = host?.ask
  if (!ask) return false
  const openCount = openCardCountOf(run)
  if (openCount === 0) return true
  if (openCount !== 1) return false
  const sole = (run.cards ?? []).find((card) => isOpenCardPhase(card.phase))
  return sole !== undefined
    && sole.blocking
    && cardViewFor(sole, run.cardUis?.[sole.id], host).view.id === questionView.id
}

/** Registered view ids in the cockpit bundle. */
export function registeredCardViewIds(): readonly string[] {
  return Object.keys(CARD_VIEWS)
}
