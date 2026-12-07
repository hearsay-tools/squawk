import { isReadDoneItem, isUnread } from '@/lib/read-state'

/**
 * The unread treatment of a task row, the same in the sidebar, the Tasks tables and the phone
 * cards: a 3px neutral bar on the row's left edge and a semibold title. The bar is neutral because
 * unread is not a status; colour stays with the status dot. A row carries no unread dot. A folded
 * section's heading keeps one (`task-section-card.tsx`), because it has no row to carry a bar.
 */
export const UNREAD_ROW_CLASS = 'rounded-l-none shadow-[inset_3px_0_0_var(--foreground)]'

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
