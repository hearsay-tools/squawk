import type { ComponentType } from 'react'
import type { ApiRun, CardField, SupervisorCard } from '@open-mercato/cezar-api-client'
import type { AskAnswerDelivery } from '@/routes/task-thread/ask-answer'
import type { ThreadAsk } from '@/routes/task-thread/thread-state'

/** Surface-owned data passed through the dock to views that need context beyond the card record. */
export interface CardViewHost {
  /** The decision frame on Tower or beside Session, without the dock strip. */
  inlineDecision?: boolean
  /** Legacy standalone pending ask with no card, or transcript-enriched ask matching a card. */
  ask?: ThreadAsk | undefined
  replyDelivery?: AskAnswerDelivery | undefined
  onShowOrigin?: ((ask?: ThreadAsk) => void) | undefined
  stop?: { onStop: () => void | Promise<unknown>; stopping: boolean } | undefined
  finish?: { onFinish: () => void | Promise<unknown>; finishing: boolean } | undefined
  /** A task action view renders either on the whole page or beside Session. */
  needsYou?: { key: string; cardId: string | null; clear: () => void } | undefined
  besideNeedsYou?: boolean | undefined
  onFocusNeedsYou?: (() => void) | undefined
  onAnswered?: (() => void) | undefined
}

export type CardValueAuthor = 'person' | 'view'

/** Props passed by the dock to every registered card view's `Open` component. */
export interface CardViewProps<P = unknown> {
  run: ApiRun
  projectId: string | undefined
  /** The remote host that runs the task; absent for the active one. */
  hostId?: string | undefined
  card: SupervisorCard
  fields: readonly CardField[]
  /** The label of the disclosure that holds the fields marked `advanced`; the `fields` view says "More options" without it. */
  advancedLabel?: string | undefined
  values: Record<string, unknown>
  /** A value that the view sets itself says `view`: the notice that the card changed then stays. */
  setValue(fieldId: string, next: unknown, by?: CardValueAuthor): void
  submit(values?: Record<string, unknown>): Promise<string | undefined> | void
  submitLabel: string
  dismiss(): void
  /** Notify the dock that this card settled via a view-owned delivery seam (e.g. `Write a reply`). */
  onSettled?: (() => void) | undefined
  busy: boolean
  error: string | undefined
  compact: boolean
  viewProps: P
  host?: CardViewHost | undefined
}

/** Structural schema interface satisfied by Zod schemas without pulling `zod` directly into `packages/web`. */
export interface CardViewPropsSchema<P = unknown> {
  safeParse(input: unknown): { success: true; data: P } | { success: false }
}

/** Static cockpit registration for one first-party Supervisor Card view. */
export interface CardViewDefinition<P = unknown> {
  id: string
  propsSchema: CardViewPropsSchema<P>
  group?: 'todo'
  /** `dock`: the dock draws the card's context and attachments above the view. `own`: the view draws
   *  its attachments, or links to them. Every view shows them before its controls. */
  frame: 'dock' | 'own'
  /** True for a `dock` view that draws the context and the attachments itself, so it can put its own
   *  content before them. The dock then draws only the title and the buttons. */
  drawsContent?: boolean | undefined
  /** Return false when required host data is missing so `cardViewFor` falls back to `fields`. */
  canRender?: ((card: SupervisorCard, host: CardViewHost | undefined) => boolean) | undefined
  /** True when `card` already represents the surface's pending `host.ask`. */
  coversHostAsk?: ((card: SupervisorCard, ask: ThreadAsk) => boolean) | undefined
  /** Fallback fields derived from `card.payload` when `cardUis` is absent. */
  fallbackFields?: ((card: SupervisorCard) => CardField[] | undefined) | undefined
  /** The name the dock tab and the card heading show, from the card and its live form values. */
  cardName?: ((card: SupervisorCard, values: Record<string, unknown>) => string) | undefined
  /** A dock view can keep draft values for unselected options out of the submission. */
  submitValues?: ((props: P, values: CardViewProps['values']) => Record<string, unknown>) | undefined
  /** What to tell the person about an accepted submit that did not take every answer. */
  submittedNotice?: ((card: SupervisorCard) => string | undefined) | undefined
  Open: ComponentType<CardViewProps<P>>
}
