import { isReadDoneItem, isUnread } from '@/lib/read-state'

/**
 * The unread treatment of a task row, the same in the sidebar, the Tasks tables and the phone
 * cards: a short teal pill inside the row's left edge (`.unread-row` in `index.css`) and a semibold
 * title. The pill is brand teal, not a status colour: colour for done or failed stays with the
 * status dot. A row carries no unread dot. A folded section's heading keeps one in the same teal
 * (`task-section-card.tsx`), because it has no row to carry a pill.
 */
export const UNREAD_ROW_CLASS = 'unread-row'

/** The unread row's name for assistive technology. The bar is paint only. */
export function UnreadMark() {
  return <span role="img" aria-label="unread" data-slot="unread-marker" className="sr-only" />
}

/**
 * A task title's weight and ink on the Tasks pages: unread is semibold, a read outcome is regular
 * and muted so the history steps back, live work is medium. Archived is all history with nothing
 * unread beside it, so its titles keep the full ink.
 */
export function taskTitleInk(run: Parameters<typeof isUnread>[0]): string {
  if (isUnread(run)) return 'font-semibold text-foreground'
  if (!isReadDoneItem(run)) return 'font-medium text-foreground'
  return run.archived ? 'font-normal text-foreground' : 'font-normal text-muted-foreground'
}
