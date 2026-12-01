import { SearchXIcon } from 'lucide-react'
import { GitCommitHorizontalIcon, TriangleAlertIcon } from '@/components/design-icons'
import { useLayoutEffect, useRef, useState } from 'react'
import type { UseQueryResult } from '@tanstack/react-query'
import type { RepoCommitPayload } from '@open-mercato/cezar-api-client'

import { isNonGatewayConflict, shouldShowQueryError } from '@/api/host-connection'
import { CenteredState } from '@/components/centered-state'
import { Diff, type DiffHandle, type DiffMode } from '@/components/diff'
import { DiffStat, Sha } from '@/components/data-primitives'
import { useIsDesktop } from '@/lib/use-desktop'
import { cn } from '@/lib/utils'
import { gitAge } from '@/routes/repo-git/git-sections'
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
  className,
}: {
  commit: UseQueryResult<RepoCommitPayload, Error>
  sha: string
  slot: string
  heading?: 'h2' | 'h3'
  diffRef?: { current: DiffHandle | null }
  /** The file as this commit holds it: expands the diff's unchanged-line gaps. */
  loadFileText?: (path: string) => Promise<string | null>
  className?: string
}) {
  const desktop = useIsDesktop()
  const [mode, setMode] = useState<DiffMode>('unified')
  const [wrap, setWrap] = useState(true)
  const section = useRef<HTMLElement>(null)
  useRevealOnSelect(section, sha)

  const showError = shouldShowQueryError(commit)
  // 409 = the server's answer (unknown sha, not a hash): a dead link, not an outage.
  // Gateway 409 host states (paused, not-hosted, etc.) are outages, not missing commits.
  const refused = isNonGatewayConflict(showError, commit.error)
  const data = commit.data

  return (
    <section
      ref={section}
      data-slot={slot}
      data-sha={sha}
      aria-label="Selected commit"
      // `overflow-clip`, not `overflow-hidden`: clipping without a scroll container, so the diff's
      // sticky file headers stick to the shell's scroller.
      className={cn('min-w-0 flex-1 scroll-mt-4 overflow-clip rounded-xl border border-border bg-card', className)}
    >
      {commit.isPending ? (
        <p data-slot="commit-loading" className="px-4 py-8 text-center text-xs text-muted-foreground">Loading commit diff…</p>
      ) : showError || !data ? (
        <CenteredState
          icon={refused ? <SearchXIcon /> : <TriangleAlertIcon size={16} />}
          tone={refused ? 'neutral' : 'danger'}
          heading="h2"
          title={refused ? 'Commit not found' : 'Could not load commit diff'}
          subtitle={commit.error?.message ?? 'Try again.'}
        />
      ) : (
        <>
          <div data-slot="commit-meta" className="flex flex-wrap items-start gap-x-3 gap-y-2 border-b border-border px-4 py-3">
            <div className="min-w-0 flex-1">
              <Heading className="break-words text-sm leading-snug font-semibold text-foreground">{data.subject}</Heading>
              <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                <span>{data.author}</span>
                <span aria-hidden="true">·</span>
                <span title={data.when}>{gitAge(data.when)}</span>
                <span aria-hidden="true">·</span>
                <Sha sha={data.sha} variant="inline" />
                <span aria-hidden="true">·</span>
                <span data-slot="commit-stat"><DiffStat stat={data.stat} /></span>
              </p>
            </div>
            <span className="flex shrink-0 items-center gap-1.5">
              <DiffViewToggles mode={mode} wrap={wrap} onModeChange={setMode} onWrapChange={setWrap} />
              <DiffViewMenu wrap={wrap} onWrapChange={setWrap} />
            </span>
          </div>
          {data.files.length === 0 ? (
            <CenteredState
              icon={<GitCommitHorizontalIcon size={16} />}
              tone="neutral"
              heading="h2"
              title="No file changes"
              subtitle="This commit carries no diff of its own — a merge commit's changes live on the commits it merged."
            />
          ) : (
            <div className="p-4 [--diff-sticky-top:0px]">
              <Diff
                // A new commit starts with its own expansions and collapses.
                key={sha}
                {...(diffRef ? { viewRef: diffRef } : {})}
                {...(loadFileText ? { loadFileText } : {})}
                files={data.files} mode={desktop ? mode : 'unified'} wrap={wrap} totals={false} className="min-w-0" />
            </div>
          )}
        </>
      )}
    </section>
  )
}

/** After a new selection (not the first render), bring the pane's top into view when it sits
 *  above the scroller's visible area. */
function useRevealOnSelect(section: { current: HTMLElement | null }, sha: string) {
  const first = useRef(sha)
  useLayoutEffect(() => {
    if (first.current === sha) return
    first.current = ''
    const node = section.current
    const scroller = node?.closest<HTMLElement>('[data-slot="main"]')
    if (!node || !scroller) return
    if (node.getBoundingClientRect().top < scroller.getBoundingClientRect().top) {
      const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      node.scrollIntoView?.({ block: 'start', behavior: reduced ? 'auto' : 'smooth' })
    }
  }, [section, sha])
}
