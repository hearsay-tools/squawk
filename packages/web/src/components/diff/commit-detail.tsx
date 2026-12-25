import { SearchXIcon } from 'lucide-react'
import { GitCommitHorizontalIcon, TriangleAlertIcon } from '@/components/design-icons'
import { useLayoutEffect, useRef, useState } from 'react'
import type { UseQueryResult } from '@tanstack/react-query'
import type { RepoCommitPayload } from '@open-mercato/cezar-api-client'

import { ApiError } from '@/api/client'
import { CenteredState } from '@/components/centered-state'
import { Diff, type DiffHandle, type DiffMode } from '@/components/diff'
import { DiffStat, Sha } from '@/components/data-primitives'
import { useIsDesktop } from '@/lib/use-desktop'
import { scrollRootOf } from '@/lib/scroll-root'
import { cn } from '@/lib/utils'
import { gitAge, gitAgeTitle } from '@/routes/repo-git/git-sections'
import { DiffViewMenu, DiffViewToggles } from '@/routes/task-git/diff-controls'

/**
 * The selected commit beside its list (hearsay-tools/squawk#4378): the commit's own heading
 * (subject, then author · age · sha · ±), the diff toggles, and the diff. Task Commits and Repo
 * Git draw this one pane on desktop. A new selection that starts above the visible part of the
 * page scrolls the pane's top into view, so a click far down the list shows its diff.
 */
export function CommitDetail({
  commit,
  sha,
  slot,
  heading: Heading = 'h2',
  diffRef,
  loadFileText,
  revealOnArrival = false,
  flushOnPhone = false,
  className,
}: {
  commit: UseQueryResult<RepoCommitPayload, Error>
  sha: string
  slot: string
  heading?: 'h2' | 'h3'
  diffRef?: { current: DiffHandle | null }
  /** The file as this commit holds it: expands the diff's unchanged-line gaps. */
  loadFileText?: (path: string) => Promise<string | null>
  /** The URL named this commit: reveal the first selection once too, as a new one, so a deep
   *  link below a stacked list shows its diff. */
  revealOnArrival?: boolean
  /** The pane sits straight in the page gutter below md: it drops its frame and side insets
   *  there, so code lines get the width the Changes tab gives them. */
  flushOnPhone?: boolean
  className?: string
}) {
  const desktop = useIsDesktop()
  const [mode, setMode] = useState<DiffMode>('unified')
  const [wrap, setWrap] = useState(true)
  const section = useRef<HTMLElement>(null)
  useRevealOnSelect(section, sha, revealOnArrival)

  // 409 = the server's answer (unknown sha, not a hash): a dead link, not an outage.
  const refused = commit.isError && commit.error instanceof ApiError && commit.error.status === 409

  return (
    <section
      ref={section}
      data-slot={slot}
      data-sha={sha}
      aria-label="Selected commit"
      // `overflow-clip`, not `overflow-hidden`: clipping without a scroll container, so the diff's
      // sticky file headers stick to the view's scroller.
      className={cn(
        'min-w-0 flex-1 scroll-mt-4 overflow-clip rounded-xl border border-border bg-card',
        flushOnPhone && 'max-md:rounded-none max-md:border-0 max-md:bg-transparent',
        className,
      )}
    >
      {commit.isPending ? (
        <p data-slot="commit-loading" className="px-4 py-8 text-center text-xs text-muted-foreground">Loading commit diff…</p>
      ) : commit.isError ? (
        <CenteredState
          icon={refused ? <SearchXIcon /> : <TriangleAlertIcon size={16} />}
          tone={refused ? 'neutral' : 'danger'}
          heading="h2"
          title={refused ? 'Commit not found' : 'Could not load commit diff'}
          subtitle={commit.error.message}
        />
      ) : (
        <>
          <div data-slot="commit-meta" className={cn('flex flex-wrap items-start gap-x-3 gap-y-2 border-b border-border px-4 py-3', flushOnPhone && 'max-md:px-0')}>
            {/* The floor sends the view toggles to their own line in a narrow pane, not the subject. */}
            <div className="min-w-[min(100%,14rem)] flex-1">
              <Heading className="break-words text-sm leading-snug font-semibold text-foreground">{commit.data.subject}</Heading>
              <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                <span>{commit.data.author}</span>
                <span aria-hidden="true">·</span>
                <span data-slot="commit-age" title={gitAgeTitle(commit.data.when, commit.data.at)}>{gitAge(commit.data.when, commit.data.at)}</span>
                <span aria-hidden="true">·</span>
                <Sha sha={commit.data.sha} variant="inline" />
                <span aria-hidden="true">·</span>
                <span data-slot="commit-stat"><DiffStat stat={commit.data.stat} /></span>
              </p>
            </div>
            <span className="flex shrink-0 items-center gap-1.5">
              <DiffViewToggles mode={mode} wrap={wrap} onModeChange={setMode} onWrapChange={setWrap} />
              <DiffViewMenu wrap={wrap} onWrapChange={setWrap} />
            </span>
          </div>
          {commit.data.files.length === 0 ? (
            <CenteredState
              icon={<GitCommitHorizontalIcon size={16} />}
              tone="neutral"
              heading="h2"
              title="No file changes"
              subtitle="This commit carries no diff of its own — a merge commit's changes live on the commits it merged."
            />
          ) : (
            <div data-slot="commit-diff-body" className={cn('p-4 [--diff-sticky-top:var(--run-header-h,0px)]', flushOnPhone && 'max-md:px-0')}>
              <Diff
                // A new commit starts with its own expansions and collapses.
                key={sha}
                {...(diffRef ? { viewRef: diffRef } : {})}
                {...(loadFileText ? { loadFileText } : {})}
                files={commit.data.files} mode={desktop ? mode : 'unified'} wrap={wrap} totals={false} className="min-w-0" />
            </div>
          )}
        </>
      )}
    </section>
  )
}

/** After a new selection, or once on arrival when `onArrival` says so, bring the pane's top into
 *  view when it sits outside the scroller's visible area: above it, or below it where the commit
 *  list stacks above the detail (a narrow side pane, hearsay-tools/squawk#4729). */
function useRevealOnSelect(section: { current: HTMLElement | null }, sha: string, onArrival: boolean) {
  const first = useRef(sha)
  const arrived = useRef(false)
  useLayoutEffect(() => {
    if (first.current === sha) {
      if (!onArrival || arrived.current) return
      arrived.current = true
    } else first.current = ''
    const node = section.current
    const scroller = scrollRootOf(node)
    if (!node || !scroller) return
    const top = node.getBoundingClientRect().top
    const visible = scroller.getBoundingClientRect()
    // A sticky page header covers the scroller's top by its scroll padding.
    const covered = Number.parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0
    if (top < visible.top + covered) {
      const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      node.scrollIntoView?.({ block: 'start', behavior: reduced ? 'auto' : 'smooth' })
    } else if (top >= visible.bottom) {
      // At once: the virtualized list above corrects the scroller's offset as it measures rows,
      // which would stop a smooth scroll partway.
      node.scrollIntoView?.({ block: 'start', behavior: 'auto' })
    }
  }, [section, sha, onArrival])
}
