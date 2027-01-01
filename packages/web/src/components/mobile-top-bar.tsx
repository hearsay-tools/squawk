import { ChevronLeftIcon } from 'lucide-react'
import { useLocation, type To } from 'react-router'

import { pushedRouteList } from '@/components/nav-items'
import { SEGMENT_CLASS } from '@/components/signal-pill'
import { NewTaskLink, ProjectSwitch, ScopeName, SearchField } from '@/components/station-bar/bar-controls'
import type { BarPanel } from '@/components/station-bar/station-bar'
import { DiamondGlyph } from '@/components/station-bar/station-glyph'
import { Button } from '@/components/ui/button'
import { Link, useNavigate } from '@/lib/project-router'
import type { ElsewhereSignal } from '@/lib/station-model'
import type { OpenBarPanel } from '@/lib/use-bar-panels'
import { cn } from '@/lib/utils'

const BAR_CLASS = 'row-start-1 min-w-0 border-b border-border bg-card pt-[env(safe-area-inset-top)] md:hidden'

/** The top bar of a list screen, below `md`: the project switch, search and New task. It is the
 *  bar of the desktop at its narrowest: `data-drop` names the labels it goes without. */
export function MobileTopBar({ project, scopeHost, elsewhere, openPanel, onOpenPanel, canCreateTask, creatingTask }: {
  /** Null is All projects. Undefined while the address does not say which: the switch then waits. */
  project: { name: string } | null | undefined
  scopeHost: string | null
  elsewhere: ElsewhereSignal | null
  openPanel: BarPanel | null
  onOpenPanel: OpenBarPanel
  canCreateTask: boolean
  creatingTask: boolean
}) {
  return (
    <header data-slot="mobile-top-bar" className={BAR_CLASS}>
      <div data-drop="search detail new-task" className="group/bar flex h-[56px] min-w-0 items-center gap-2 px-2">
        {project === undefined ? null : (
          <ProjectSwitch project={project} scopeHost={scopeHost} elsewhere={elsewhere} open={openPanel === 'projects'} onClick={(event) => onOpenPanel('projects', event.currentTarget)} className="min-w-0 shrink" />
        )}
        <div className="flex-1" />
        <SearchField />
        {canCreateTask ? <NewTaskLink current={creatingTask} /> : null}
      </div>
    </header>
  )
}

/**
 * Back from a pushed screen, for its Back button and its edge swipe.
 *
 * Back returns to where the user came from when the app has in-app history (react-router's
 * `history.state.idx` counts entries pushed by this session), and falls to the screen's own list
 * (Tasks, or the GitHub list of an issue or a pull request) when the screen was opened cold — a
 * deep link or a reload — where `navigate(-1)` would leave the app.
 */
export function useShellBack(): () => void {
  const navigate = useNavigate()
  const { pathname, search } = useLocation()
  return () => {
    const idx = (window.history.state as { idx?: unknown } | null)?.idx
    if (typeof idx === 'number' && idx > 0) navigate(-1)
    else navigate(pushedRouteList(pathname, search) ?? '/')
  }
}

/** The pushed screen's bar: back, the tasks that wait elsewhere in the project, then whatever the
 *  routed view publishes into the slot (a task's title, state line and run actions, a GitHub
 *  item's title and its action — see `mobile-run-bar.tsx`). */
export function PushedTopBar({ project, scopeHost, onSlot, othersWaiting }: {
  project: { name: string } | null | undefined
  scopeHost: string | null
  onSlot: (slot: HTMLElement | null) => void
  /** How many other tasks of the project need the user. Zero draws no chip. */
  othersWaiting: number
}) {
  const goBack = useShellBack()
  return (
    <header data-slot="mobile-top-bar" data-mode="task" className={BAR_CLASS}>
      {project && scopeHost ? (
        <span data-slot="mobile-task-scope" className="flex min-w-0 items-center gap-1.5 px-3 [padding-block-start:0.25rem] text-xs font-medium text-muted-foreground">
          <ScopeName host={scopeHost} name={project.name} singleLine />
        </span>
      ) : null}
      {/* At least 56px: a two-line title and its status pill grow the bar and keep 8px above and below. */}
      <div className="flex min-h-[56px] min-w-0 items-center gap-[4px] px-[8px] py-2">
        <Button
          variant="ghost"
          aria-label="Back"
          data-slot="mobile-back"
          onClick={goBack}
          size="icon"
          className="shrink-0 p-0 text-foreground"
        >
          <ChevronLeftIcon className="size-[22px]" aria-hidden="true" />
        </Button>
        {othersWaiting > 0 ? <OthersWaitingChip count={othersWaiting} to="/needs-you" /> : null}
        {/* The routed view's portal target; empty while the run loads. */}
        <div data-slot="mobile-run-bar" ref={onSlot} className="flex min-w-0 flex-1 items-center gap-[4px]" />
      </div>
    </header>
  )
}

/** The tab bar is hidden on a pushed screen, so its bar says that other tasks wait. The pill is
 *  small and the link around it is the 44px target. */
function OthersWaitingChip({ count, to }: { count: number; to: To }) {
  const words = `${count} other ${count === 1 ? 'task needs' : 'tasks need'} you`
  return (
    <Link to={to} aria-label={`${words}: open Tower`} title={words} data-slot="others-waiting" className="flex h-tap min-w-tap shrink-0 items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-ring">
      <span aria-hidden="true" className={cn('inline-flex h-6 items-center gap-1.5 rounded-full px-2 font-mono text-xs font-semibold tabular-nums', SEGMENT_CLASS.amber)}>
        <DiamondGlyph />
        {count}
      </span>
    </Link>
  )
}
