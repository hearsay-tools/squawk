import type { ComponentType } from 'react'
import type * as React from 'react'
import type { ReferenceStatus } from '@open-mercato/cezar-api-client'

import {
  CircleCheckIcon, CircleDotIcon, CircleSlashIcon, CircleXIcon, GitMergeIcon, GitPullRequestClosedIcon,
  GitPullRequestDraftIcon, GitPullRequestIcon, MessageSquareWarningIcon, TriangleAlertIcon,
} from '@/components/design-icons'
import type { ReferenceStatusTone } from '@/lib/reference-status'
import { cn } from '@/lib/utils'

/**
 * The one grammar for a pull request or issue reference, on every surface:
 *
 *   mark · number · problem mark
 *
 * The MARK's shape tells the kind and, for a finished item, how it ended: a pull request is a
 * branch shape, an issue is a circle. Its colour tells the state, and the number takes the same
 * colour. The PROBLEM mark comes after the number and exists only when something needs work, so a
 * failing pull request differs from a ready one by more than its hue.
 */
export type ReferenceKind = 'PR' | 'Issue'

type Glyph = ComponentType<React.SVGProps<SVGSVGElement>>

/** Statuses whose mark is not the kind's resting shape. Every other pull request status is an
 *  open pull request, and every other issue status is an open issue. */
const PR_MARK: Partial<Record<ReferenceStatus, Glyph>> = {
  draft: GitPullRequestDraftIcon,
  merged: GitMergeIcon,
  closed: GitPullRequestClosedIcon,
}
const ISSUE_MARK: Partial<Record<ReferenceStatus, Glyph>> = {
  completed: CircleCheckIcon,
  'not-planned': CircleSlashIcon,
}

/** The kind-shaped glyph. No status known still draws the kind: that much is always known. */
export function referenceMarkIcon(kind: ReferenceKind, status: ReferenceStatus | undefined): Glyph {
  if (kind === 'PR') return (status && PR_MARK[status]) ?? GitPullRequestIcon
  return (status && ISSUE_MARK[status]) ?? CircleDotIcon
}

const PROBLEM_MARK: Partial<Record<ReferenceStatus, Glyph>> = {
  'changes-requested': MessageSquareWarningIcon,
  'checks-failing': CircleXIcon,
}

/** Text colour per tone: the mark and the number share it. */
export const REFERENCE_TONE_TEXT: Record<ReferenceStatusTone, string> = {
  success: 'text-semantic-green',
  danger: 'text-semantic-red',
  accent: 'text-accent-text',
  merged: 'text-merged-text',
  info: 'text-semantic-info',
  neutral: 'text-muted-foreground',
  pending: 'text-semantic-amber',
  conflict: 'text-semantic-conflict',
}

/** The leading mark. It takes the colour of its parent and the size of its text, so one component
 *  fits a 12px sidebar line and a 14px tab. Checks that still run pulse. */
export function ReferenceMark({
  kind,
  status,
  named = false,
  className,
}: {
  kind: ReferenceKind
  /** Absent = nothing known: the kind's resting shape, with no claim about state. */
  status?: ReferenceStatus | undefined
  /** The mark names the kind to a screen reader. For a reference whose own element has no
   *  accessible name (plain text, not a link), where `#402` alone would not say what it is. */
  named?: boolean
  className?: string | undefined
}) {
  const Icon = referenceMarkIcon(kind, status)
  return (
    <Icon
      data-slot="reference-mark"
      data-kind={kind === 'PR' ? 'pr' : 'issue'}
      className={cn('size-[1.1em] shrink-0', status === 'checks-pending' && 'animate-pulse motion-reduce:animate-none', className)}
      {...(named ? { 'aria-label': kind === 'PR' ? 'Pull request' : 'Issue' } : { 'aria-hidden': true })}
    />
  )
}

/** The trailing mark: merge conflicts, failing checks or requested changes. Nothing otherwise. */
export function ReferenceProblemMark({
  status,
  conflicting = false,
  className,
}: {
  status?: ReferenceStatus | undefined
  conflicting?: boolean
  className?: string | undefined
}) {
  const Icon = conflicting ? TriangleAlertIcon : status ? PROBLEM_MARK[status] : undefined
  if (!Icon) return null
  return <Icon data-slot="reference-problem" className={cn('size-[0.95em] shrink-0', className)} aria-hidden="true" />
}
