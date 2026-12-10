import type { ComponentType } from 'react'
import type { ApiRun, CardField, SupervisorCard } from '@open-mercato/cezar-api-client'
import type { AskAnswerDelivery } from '@/routes/task-thread/ask-answer'
import type { AskCardFold } from '@/routes/task-thread/ask-card'
import type { ThreadAsk } from '@/routes/task-thread/thread-state'

/** Surface-owned data passed through the dock to views that need context beyond the card record. */
export interface CardViewHost {
  ask?: ThreadAsk | undefined
  replyDelivery?: AskAnswerDelivery | undefined
  onShowOrigin?: (() => void) | undefined
  stop?: { onStop: () => void | Promise<unknown>; stopping: boolean } | undefined
  finish?: { onFinish: () => void | Promise<unknown>; finishing: boolean } | undefined
  fold?: AskCardFold | undefined
  joinReplyComposer?: boolean | undefined
  onAnswered?: (() => void) | undefined
}

/** Props passed by the dock to every registered card view's `Open` component. */
export interface CardViewProps<P = unknown> {
  run: ApiRun
  projectId: string | undefined
  card: SupervisorCard
  fields: readonly CardField[]
  values: Record<string, unknown>
  setValue(fieldId: string, next: unknown): void
  submit(values?: Record<string, unknown>): Promise<string | undefined> | void
  submitLabel: string
  dismiss(): void
  busy: boolean
  error: string | undefined
  surface: 'thread' | 'drawer'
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
  frame: 'dock' | 'own'
  /** Return false when required host data is missing so `cardViewFor` falls back to `fields`. */
  canRender?: ((card: SupervisorCard, host: CardViewHost | undefined) => boolean) | undefined
  /** True when `card` already represents the surface's pending `host.ask`. */
  coversHostAsk?: ((card: SupervisorCard, ask: ThreadAsk) => boolean) | undefined
  /** Fallback fields derived from `card.payload` when `cardUis` is absent. */
  fallbackFields?: ((card: SupervisorCard) => CardField[] | undefined) | undefined
  Open: ComponentType<CardViewProps<P>>
}
