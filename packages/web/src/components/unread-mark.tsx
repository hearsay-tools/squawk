import { cn } from '@/lib/utils'
import { isReadDoneItem, isUnread } from '@/lib/read-state'

/**
 * The unread treatment of a task row, the same in the sidebar, the Tasks tables and the phone
 * cards: a semibold title and a small brand-teal dot after it (`UnreadMark`). The dot is brand
 * teal, not a status colour: colour for done or failed stays with the status dot. An unread row
 * has no left bar: in the sidebar the left bar marks only the open task. The class has no paint;
 * it names the unread row for tests and styles that look for it.
 */
export const UNREAD_ROW_CLASS = 'unread-row'

/** The unread dot after a row's title, named for assistive technology. */
export function UnreadMark({ className }: { className?: string | undefined }) {
  return <span role="img" aria-label="unread" data-slot="unread-marker" className={cn('size-[6px] shrink-0 rounded-full bg-accent-text', className)} />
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
