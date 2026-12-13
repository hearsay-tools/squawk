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
 *   mark (with its problem badge) · number
 *
 * The MARK's shape tells the kind and, for a finished item, how it ended: a pull request is a
 * branch shape, an issue is a circle. Its colour tells the state, and the number takes the same
 * colour. The PROBLEM badge sits on the mark's lower right corner and exists only when something
 * needs work, so a failing pull request differs from a ready one by more than its hue.
 *
 * The badge is positioned over the mark's corner and takes no space in the line (it overhangs the
 * mark's box by a hair, into the gap after it), so a reference has the same width with and without a
 * problem. A status can arrive or change after paint (a refetch on focus, a live read), and a row
 * of references must not move under a pointer when it does (hearsay-tools/squawk#5065).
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

/** The badge glyph for a state that needs work: a conflict wins over the status beside it. */
export function referenceProblemIcon(status: ReferenceStatus | undefined, conflicting = false): Glyph | undefined {
  if (conflicting) return TriangleAlertIcon
  return status ? PROBLEM_MARK[status] : undefined
}

/** The badge's size and the gap cut around it, in the mark's own `em`. The badge's centre sits at
 *  `BADGE_CENTRE` from the mark's top left corner, so it overhangs the 1.1em box by a hair and
 *  stays inside the reference's padding. */
const BADGE_SIZE = 0.7
const BADGE_CENTRE = 0.85
const BADGE_CUT = BADGE_SIZE / 2 + 0.08

/** The leading mark. It takes the colour of its parent and the size of its text, so one component
 *  fits a 12px sidebar line and a 14px tab. Checks that still run pulse. A state that needs work
 *  adds a corner badge inside the same box; the kind glyph is cut away under it, so the two never
 *  blur together on any background. */
export function ReferenceMark({
  kind,
  status,
  conflicting = false,
  named = false,
}: {
  kind: ReferenceKind
  /** Absent = nothing known: the kind's resting shape, with no claim about state. */
  status?: ReferenceStatus | undefined
  /** The pull request will not merge: the badge is the conflict triangle. */
  conflicting?: boolean
  /** The mark names the kind to a screen reader. For a reference whose own element has no
   *  accessible name (plain text, not a link), where `#402` alone would not say what it is. */
  named?: boolean
}) {
  const Icon = referenceMarkIcon(kind, status)
  const Problem = referenceProblemIcon(status, conflicting)
  const mark = (
    <Icon
      data-slot="reference-mark"
      data-kind={kind === 'PR' ? 'pr' : 'issue'}
      className={cn('size-[1.1em] shrink-0', status === 'checks-pending' && 'animate-pulse motion-reduce:animate-none')}
      {...(Problem ? { style: { maskImage: `radial-gradient(circle at ${BADGE_CENTRE}em ${BADGE_CENTRE}em, transparent ${BADGE_CUT}em, black ${BADGE_CUT + 0.01}em)` } } : {})}
      {...(named ? { 'aria-label': kind === 'PR' ? 'Pull request' : 'Issue' } : { 'aria-hidden': true })}
    />
  )
  if (!Problem) return mark
  return (
    <span data-slot="reference-mark-frame" className="relative inline-flex size-[1.1em] shrink-0">
      {mark}
      <Problem
        data-slot="reference-problem"
        className="absolute"
        style={{
          width: `${BADGE_SIZE}em`,
          height: `${BADGE_SIZE}em`,
          left: `${BADGE_CENTRE - BADGE_SIZE / 2}em`,
          top: `${BADGE_CENTRE - BADGE_SIZE / 2}em`,
        }}
        aria-hidden="true"
      />
    </span>
  )
}
