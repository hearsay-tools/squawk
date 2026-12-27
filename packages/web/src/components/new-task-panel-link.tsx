import type { AnchorHTMLAttributes, MouseEvent, ReactNode } from 'react'

import { Link } from '@/lib/project-router'
import { openNewTaskPanel } from '@/lib/new-task-panel-events'

/** A normal /new link that opens the in-page panel only for an unmodified primary click. */
export function NewTaskPanelLink({ children, onClick, ...props }: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & { children: ReactNode }) {
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event)
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
    if (openNewTaskPanel()) event.preventDefault()
  }
  return <Link to="/new" {...props} onClick={handleClick}>{children}</Link>
}
