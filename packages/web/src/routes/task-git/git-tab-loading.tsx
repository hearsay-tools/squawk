import type { ReactNode } from 'react'
import { LoaderCircleIcon, SearchXIcon } from 'lucide-react'
import { TriangleAlertIcon } from '@/components/design-icons'
import { Link } from '@/lib/project-router'

import { ApiError } from '@/api/client'
import { shouldShowRunLoadError } from '@/api/host-connection'
import { CenteredState } from '@/components/centered-state'
import { ReadingPage } from '@/components/page-shell'
import { Button } from '@/components/ui/button'

/** The git tabs these states stand in for — never Session, never an item tab (#692). */
type GitTab = 'changes' | 'files' | 'commits'

/**
 * The Changes/Files tabs' loading + error surfaces, in their own module for the same reason
 * as thread-loading.tsx: they double as the routes' `Suspense` fallbacks (routes.tsx), and a
 * fallback must not import anything from the chunk it is standing in for.
 */
export function GitTabLoading({ tab }: { tab: GitTab }) {
  return (
    <ReadingPage route={`task-${tab}`} density="sparse" flushPadding>
      <CenteredState
        icon={<LoaderCircleIcon className="motion-safe:animate-spin" />}
        tone="neutral"
        title={tab === 'changes' ? 'Loading changes…' : 'Loading files…'}
        subtitle="Fetching the run record."
      />
    </ReadingPage>
  )
}

/** Return the loading/error fallback for a git tab's run query, or `null` when cached data can render. */
export function gitTabRunFallback(
  tab: GitTab,
  run: { isPending: boolean; isError: boolean; data?: unknown; error: Error | null },
): ReactNode | null {
  if (run.isPending) return <GitTabLoading tab={tab} />
  if (shouldShowRunLoadError(run)) return <GitTabLoadError tab={tab} error={run.error!} />
  if (!run.data) return <GitTabLoading tab={tab} />
  return null
}

/** The run fetch failed — same grammar as the thread route's error state (task-thread.tsx),
 *  because a dead `/tasks/:id/changes` link deserves the same honesty as a dead `/tasks/:id`.
 *  The item tabs (`github-item`, #692) share it: a dead `/tasks/:id/pr/5` is the same dead run. */
export function GitTabLoadError({ tab, error }: { tab: GitTab | 'github-item'; error: Error }) {
  const notFound = error instanceof ApiError && error.status === 404
  return (
    <ReadingPage route={`task-${tab}`} density="empty" flushPadding>
      <CenteredState
        icon={notFound ? <SearchXIcon /> : <TriangleAlertIcon size={16} />}
        tone={notFound ? 'neutral' : 'danger'}
        title={notFound ? 'Task not found' : 'Could not load this task'}
        subtitle={
          notFound
            ? 'No run has this id. It may have been deleted, or the link is from another machine.'
            : error.message
        }
        actions={
          <Button asChild variant="outline">
            <Link to="/">Back to tasks</Link>
          </Button>
        }
      />
    </ReadingPage>
  )
}
