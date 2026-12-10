import { emptyCardViewPropsSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { fieldsView } from './fields-view'
import type { CardViewDefinition } from './types'

/**
 * Grouped checklist view (`group: 'todo'`) for manual items and plugin kinds that share the
 * **To do** dock link (`.ai/specs/2026-12-09-supervisor-card-views.md` §2–§3).
 *
 * The dock groups every card resolving to a `group: 'todo'` view under one **To do** tab and
 * renders each item inside the shared compact checklist shell (blocking items first). When a
 * checklist card declares extra interactive fields, those render via `fieldsView.Open`.
 */
export const checklistView: CardViewDefinition<Record<string, never>> = {
  id: 'checklist',
  propsSchema: emptyCardViewPropsSchema,
  group: 'todo',
  frame: 'dock',
  Open: fieldsView.Open,
}
