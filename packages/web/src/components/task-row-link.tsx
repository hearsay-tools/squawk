import type * as React from 'react'
import { Link as RouterLink } from 'react-router'

import { Link as ScopedLink } from '@/lib/project-router'

/** The link of a task row (`TaskRowModel.href`). A row of a project page has an address without its
 *  project, so its link is `scoped`. A row of another host opens as a full page (`fullPageNav`). */
export function TaskRowLink({ scoped, fullPage = false, to, children, ...props }: {
  scoped: boolean
  fullPage?: boolean | undefined
  to: string
  className?: string | undefined
  title?: string | undefined
  children: React.ReactNode
} & Record<string, unknown>) {
  if (fullPage) return <a href={to} {...props}>{children}</a>
  if (scoped) return <ScopedLink to={to} {...props}>{children}</ScopedLink>
  return <RouterLink to={to} {...props}>{children}</RouterLink>
}
