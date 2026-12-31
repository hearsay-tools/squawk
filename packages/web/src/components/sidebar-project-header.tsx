import { projectAddress } from '@/api/run-address'
import { useMutation } from '@tanstack/react-query'
import { CheckCheckIcon, CopyIcon, EllipsisIcon, ExternalLinkIcon } from 'lucide-react'
import { useRef, useState } from 'react'

import { observedResult } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { formatApiError, openProjectIn } from '@/api/client'
import { useHealth, useMarkRunSeen, useOpenTargets, useProjects, useProjectRuns } from '@/api/queries'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { cliTargetRunner, openInIcon } from '@/components/open-in-menu'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal,
  DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent,
  DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { toast } from '@/components/ui/toaster'
import { useActiveProjectId } from '@/lib/project-router'
import { isUnread } from '@/lib/read-state'
import { skippedLines } from '@/lib/stale-result'
import { isOwnedWorker, runTitle } from '@/lib/task-groups'
import { cn } from '@/lib/utils'

const menuClass = 'w-[228px] rounded-[10px] border-border bg-sidebar p-[5px] text-foreground shadow-[0_10px_28px_#00000047] motion-reduce:animate-none'
const itemClass = 'h-8 gap-2.5 rounded-[6px] px-[9px] py-0 text-[13px] focus:bg-sidebar-row-hover focus:text-foreground [&_svg]:size-[15px] [&_svg]:text-soft-foreground focus:[&_svg]:text-foreground max-md:min-h-tap'

/** The open project's id and name: the registry first, then the boot project's own repo (a task
 * worktree is never registered). */
export function useActiveProjectIdentity() {
  const activeProjectId = useActiveProjectId()
  const health = useHealth()
  const registry = useProjects()
  const projectId = activeProjectId ?? registry.data?.bootProject ?? health.data?.bootProject ?? null
  const { project, root } = menuProjectIdentity(registry, health, projectId)
  return { health, projectId, name: project?.name ?? root?.split(/[\\/]/).filter(Boolean).at(-1) }
}

/** This project's registry entry and root, as the menu's Copy path and Open in need them: the
 *  registry first, then the boot project's own repo (a task worktree is never registered). */
function menuProjectIdentity(registry: ReturnType<typeof useProjects>, health: ReturnType<typeof useHealth>, projectId: string | null) {
  const bootId = registry.data?.bootProject ?? health.data?.bootProject ?? null
  const project = registry.data?.projects.find((entry) => entry.id === projectId)
  const bootRepo = bootId !== null && projectId === bootId ? health.data?.repo : undefined
  const root = project?.root ?? bootRepo?.root
  return { bootId, project, root }
}

/** Mark all read works on the runs the list already shows: never while a batch is in flight,
 *  never without an answer and never with nothing unread. */
function markAllReadDisabled({ marking, runs, unread }: {
  marking: boolean
  runs: ReturnType<typeof useProjectRuns>
  unread: RunSummary[]
}): boolean {
  return marking || runs.isError || runs.data === undefined || unread.length === 0
}

/** The Mark all read line: the batch state first, then a state word while the runs answer,
 *  else how many are unread. */
function markAllReadLabel({ marking, runs, unread }: {
  marking: boolean
  runs: ReturnType<typeof useProjectRuns>
  unread: RunSummary[]
}): string {
  return marking ? 'Marking…' : runs.isError ? 'Unavailable' : runs.data === undefined ? 'Loading…' : `${unread.length} unread`
}

/** Nothing to open or copy: the project's folder is gone or its root is unknown. */
function openInDisabled(root: string | undefined, project: ReturnType<typeof menuProjectIdentity>['project']): boolean {
  return !root || project?.status === 'missing'
}

/**
 * The `…` menu of the open project in the project switch: Mark all read, and Open in and Copy path
 * with the local handoff. It reads its own data (health, registry, runs) from the query cache the
 * shell already fills; `projectId` says which project it acts on.
 */
export function ProjectMenu({ projectId, triggerClassName }: {
  projectId: string
  /** Size classes for the trigger. */
  triggerClassName?: string
}) {
  const health = useHealth()
  const registry = useProjects()
  const [marking, setMarking] = useState(false)
  const { bootId, project, root } = menuProjectIdentity(registry, health, projectId)
  const runs = useProjectRuns(projectId, projectId !== 'default' || bootId !== null)
  const seen = useMarkRunSeen(projectAddress({ projectId }))
  const currentProject = useRef(projectId)
  currentProject.current = projectId
  const local = health.data?.capabilities.localHandoff === true
  const unread = (runs.data ?? []).filter((run) => !isOwnedWorker(run) && isUnread(run))

  async function markAllRead() {
    setMarking(true)
    const failures: { title: string; reason: string }[] = []
    try {
      // Sequential mutations preserve each optimistic receipt if a later request rolls back.
      // Stop the batch if navigation switches the API scope while a receipt is in flight.
      for (const run of unread) {
        if (currentProject.current !== projectId) break
        try {
          await seen.mutateAsync(run.id, { expectedResult: observedResult(run) })
        } catch (error) {
          failures.push({ title: runTitle(run), reason: formatApiError(error) })
        }
      }
      if (failures.length > 0) toast([`Could not mark ${failures.length} task${failures.length === 1 ? '' : 's'} read.`, ...skippedLines(failures)].join('\n'), { tone: 'danger' })
    } finally { setMarking(false) }
  }

  async function copyPath() {
    if (!root) return
    try {
      await navigator.clipboard.writeText(root)
      toast('Project folder copied')
    } catch {
      toast(`Could not copy path: ${root}`, { tone: 'danger' })
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button data-slot="project-menu-trigger" type="button" aria-label="Project menu" className={cn('flex shrink-0 items-center justify-center rounded-[6px] text-soft-foreground hover:bg-sidebar-row-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring data-[state=open]:bg-sidebar-row-selected data-[state=open]:text-foreground', triggerClassName)}>
          <EllipsisIcon aria-hidden="true" className="size-[15px]" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={4} className={menuClass}>
        <DropdownMenuItem className={itemClass} disabled={markAllReadDisabled({ marking, runs, unread })} onSelect={() => { void markAllRead() }}>
          <CheckCheckIcon aria-hidden="true" /> Mark all read
          <span className="ml-auto text-xs text-soft-foreground">{markAllReadLabel({ marking, runs, unread })}</span>
        </DropdownMenuItem>
        {local && <>
          <DropdownMenuSeparator className="mx-0" />
          <ProjectOpenSubmenu projectId={projectId} disabled={openInDisabled(root, project)} />
          <DropdownMenuItem className={itemClass} disabled={!root} onSelect={() => { void copyPath() }}>
            <CopyIcon aria-hidden="true" /> Copy path
          </DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Mount the machine-level query only when the local handoff capability allows it. */
function ProjectOpenSubmenu({ disabled, projectId }: { disabled: boolean; projectId: string }) {
  const targets = useOpenTargets()
  const open = useMutation({
    mutationFn: (target: string) => openProjectIn(target, projectId),
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
    onSuccess: () => toast('Opening project folder'),
  })
  const choices = (targets.data?.targets ?? []).filter((target) => cliTargetRunner(target.id) === undefined)
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger className={itemClass} disabled={disabled || open.isPending}>
        <ExternalLinkIcon aria-hidden="true" /> Open in
      </DropdownMenuSubTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSubContent className={menuClass}>
          {choices.map((target) => {
            const Icon = openInIcon(target)
            return <DropdownMenuItem key={target.id} className={itemClass} data-target={target.id} onSelect={() => open.mutate(target.id)}><Icon aria-hidden="true" />{target.label}</DropdownMenuItem>
          })}
          {choices.length === 0 && <DropdownMenuItem className={itemClass} disabled>{targets.isError ? 'Apps unavailable' : targets.isPending ? 'Loading apps…' : 'No apps available'}</DropdownMenuItem>}
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  )
}
