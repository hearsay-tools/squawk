import { ServerIcon } from 'lucide-react'

import type { HostProjectsEntry, ProjectListEntry } from '@open-mercato/cezar-api-client'
import { hostLabelFor } from '@/api/client-core'
import { useMainHosts } from '@/api/hosts'
import { HostStatePill } from '@/components/host-state-pill'
import { PickerPill } from '@/components/picker-pill'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu'
import { localHostLabel } from '@/lib/host-context'
import { orderHosts } from '@/lib/host-state'

import type { RemoteCheckout } from './new-task-projects'
import type { PendingHostArrival } from './new-task-controller'
import {
  readFreshDraft,
  type TaskDestination,
  type HostDraftHandoffMode,
} from './new-task-draft'
export interface RunOnTarget extends RemoteCheckout {
  /** Composite menu value (`<encodedHostId>:<encodedProjectId>`). */
  value: string
  /** True when the same host has more than one matching checkout of this repository. */
  multipleOnHost: boolean
  /** True when two matching checkouts on the same host also share `project.name`. */
  duplicateNameOnHost: boolean
}

export interface RunOnTargets {
  connected: readonly RunOnTarget[]
  unavailable: readonly HostProjectsEntry[]
  visible: boolean
}

const EMPTY_TARGETS: RunOnTargets = {
  connected: [],
  unavailable: [],
  visible: false,
}

let hostBackNavigator: (fallbackHref: string) => void = (fallbackHref) => {
  if (window.history.length > 1) {
    window.history.back()
  } else {
    window.location.assign(fallbackHref)
  }
}

/** Return to the root composer after cancelling a host arrival dialog (overridable in unit tests). */
export function navigateBackToRoot(fallbackHref: string): void {
  hostBackNavigator(fallbackHref)
}

/** Test seam for observing back navigations from the host arrival dialog. */
export function setHostBackNavigatorForTests(fn: ((fallbackHref: string) => void) | null): void {
  hostBackNavigator = fn ?? ((fallbackHref) => {
    if (window.history.length > 1) {
      window.history.back()
    } else {
      window.location.assign(fallbackHref)
    }
  })
}

export function runOnOptionValue(hostId: string, projectId: string): string {
  return `${encodeURIComponent(hostId)}:${encodeURIComponent(projectId)}`
}

/**
 * Resolve choosable connected host checkouts and non-connected saved hosts for `currentProject`.
 * Compares server-computed `repoIdentity` strings strictly with `===`; never parses or normalizes.
 * Connected hosts whose projects could not be read (`projects === null`) are omitted.
 */
export function resolveRunOnTargets(
  currentProject: Pick<ProjectListEntry, 'repoIdentity'> | undefined,
  savedHosts: readonly HostProjectsEntry[],
): RunOnTargets {
  const identity = currentProject?.repoIdentity
  if (!identity || savedHosts.length === 0) return EMPTY_TARGETS

  const connected: RunOnTarget[] = []
  const unavailable: HostProjectsEntry[] = []

  for (const host of orderHosts(savedHosts)) {
    if (host.state !== 'connected') {
      unavailable.push(host)
      continue
    }
    if (host.projects === null) continue
    const matches = host.projects.filter(
      (project) => project.status !== 'missing' && project.repoIdentity === identity,
    )
    if (matches.length === 0) continue
    const nameCounts = new Map<string, number>()
    for (const project of matches) {
      nameCounts.set(project.name, (nameCounts.get(project.name) ?? 0) + 1)
    }
    for (const project of matches) {
      connected.push({
        value: runOnOptionValue(host.id, project.id),
        hostId: host.id,
        hostLabel: host.label,
        project,
        multipleOnHost: matches.length > 1,
        duplicateNameOnHost: (nameCounts.get(project.name) ?? 0) > 1,
      })
    }
  }

  if (connected.length === 0) return EMPTY_TARGETS
  return { connected, unavailable, visible: true }
}

function projectOptionDesc(project: ProjectListEntry | undefined): string | undefined {
  if (!project) return undefined
  return project.branch ? `${project.name} · ${project.branch}` : project.name
}

function targetOptionDesc(target: RunOnTarget): string | undefined {
  if (!target.multipleOnHost) return projectOptionDesc(target.project)
  if (target.duplicateNameOnHost) {
    return target.project.branch ? `${target.project.id} · ${target.project.branch}` : target.project.id
  }
  return target.project.branch
}

export function checkoutDestination(project: ProjectListEntry, hostId: string | null, hostLabel: string): TaskDestination {
  return { hostId, hostLabel, projectId: project.id, name: project.name, repoIdentity: project.repoIdentity ?? null }
}

function matchesTarget(project: ProjectListEntry | undefined, target: TaskDestination) {
  return project && project.status !== 'missing' && (target.repoIdentity === null || project.repoIdentity === target.repoIdentity)
}

function localCopy(projects: readonly ProjectListEntry[], origin: string | undefined, identity: string | null | undefined) {
  if (!identity) return undefined
  const matches = projects.filter(entry => entry.status !== 'missing' && entry.repoIdentity === identity)
  return matches.length === 1 ? matches[0] : matches.find(entry => entry.id === origin)
}

/** A host refresh can disable the selected checkout, never choose another in its place. */
export function runOnSelection(projects: readonly ProjectListEntry[], hosts: readonly HostProjectsEntry[], origin: string | undefined, target?: TaskDestination | null) {
  const host = hosts.find(entry => entry.id === target?.hostId)
  const remote = target?.hostId != null
  const pool = remote ? host?.projects : projects
  const project = pool?.find(entry => entry.id === (target?.projectId ?? origin))
  const available = !target || (!!matchesTarget(project, target) && (!remote || host?.state === 'connected'))
  const identity = target?.repoIdentity ?? project?.repoIdentity
  const local = remote ? localCopy(projects, origin, identity) : project
  const targets = resolveRunOnTargets(identity ? { repoIdentity: identity } : undefined, hosts)
  const label = remote ? host?.label ?? target.hostLabel : localHostLabel()
  return { project, label, local, targets, available, remote, target }
}

/** Disconnected saved hosts listed below a separator with their `HostStatePill`, never selectable. */
function UnavailableHostRows({ hosts }: { hosts: readonly HostProjectsEntry[] }) {
  if (hosts.length === 0) return null
  return (
    <>
      <DropdownMenuSeparator />
      {hosts.map((host) => (
        <DropdownMenuItem
          key={host.id}
          disabled
          data-slot="run-on-host-unavailable"
          data-host-id={host.id}
          data-host-state={host.state}
          className="justify-between gap-2.5 ps-8 data-[disabled]:opacity-100"
        >
          <span className="min-w-0 truncate text-[13px] font-medium text-muted-foreground">
            {host.label}
          </span>
          <HostStatePill state={host.state} className="shrink-0" />
        </DropdownMenuItem>
      ))}
    </>
  )
}

export function RunOnPill({ selection, disabled, onSelect }: {
  selection: ReturnType<typeof runOnSelection>
  disabled: boolean
  onSelect: (target: TaskDestination) => void
}) {
  const { local, targets, target, label } = selection
  const localDesc = projectOptionDesc(local)
  const options = [
    ...(local ? [{
      value: 'local',
      label: localHostLabel(),
      ...(localDesc ? { desc: localDesc } : {}),
    }] : []),
    ...targets.connected.map((target) => {
      const desc = targetOptionDesc(target)
      return {
        value: target.value,
        label: target.multipleOnHost ? `${target.hostLabel} · ${target.project.name}` : target.hostLabel,
        ...(desc ? { desc } : {}),
      }
    }),
  ]

  return (
    <PickerPill
      icon={<ServerIcon aria-hidden="true" className="size-[18px] shrink-0 text-accent-text" />}
      slot="run-on-pill"
      ariaLabel="Run on"
      label={label}
      value={target?.hostId != null ? runOnOptionValue(target.hostId, target.projectId) : 'local'}
      disabled={disabled}
      readOnly={options.length === 0}
      options={options}
      onPick={(next) => {
        if (next === 'local' && local) return onSelect(checkoutDestination(local, null, localHostLabel()))
        const target = targets.connected.find((entry) => entry.value === next)
        if (target) onSelect(checkoutDestination(target.project, target.hostId, target.hostLabel))
      }}
      footer={<UnavailableHostRows hosts={targets.unavailable} />}
    />
  )
}

/**
 * Host-side arrival dialog shown when a draft arrives from the root and this host's own project
 * draft key already holds an unsent draft. Reads the live host draft so cross-tab edits are seen.
 */
export function RunOnArrivalDialog({
  pending,
  draftProjectId,
  projects,
  onCancel,
  onConfirm,
}: {
  pending: PendingHostArrival | null
  draftProjectId: string | null
  projects: readonly ProjectListEntry[]
  onCancel: () => void
  onConfirm: (mode: HostDraftHandoffMode) => void
}) {
  const hosts = useMainHosts({ enabled: pending !== null })
  if (!pending) return null
  const hostLabel = hosts.data?.hosts.find((host) => host.id === pending.hostId)?.label ?? hostLabelFor(pending.hostId)
  const projectName = projects.find((project) => project.id === pending.projectId)?.name ?? pending.projectId
  const existingHostDraft = readFreshDraft(draftProjectId).text

  return (
    <AlertDialog open onOpenChange={(open) => { if (!open) onCancel() }}>
      <AlertDialogContent data-slot="run-on-arrival-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>{`Move draft to ${hostLabel}?`}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="flex flex-col gap-2.5 text-sm text-muted-foreground">
              <p>
                <span className="font-medium text-foreground">{hostLabel}</span> already has an unsent draft
                for <span className="font-medium text-foreground">{projectName}</span>.
              </p>
              <div className="flex flex-col gap-1">
                <p className="text-xs font-medium text-foreground">{`Draft on ${hostLabel}`}</p>
                <blockquote
                  data-slot="run-on-existing-draft"
                  className="max-h-24 overflow-y-auto rounded-md border border-border bg-muted/50 px-3 py-2 text-xs whitespace-pre-wrap break-words text-foreground"
                >
                  {existingHostDraft}
                </blockquote>
              </div>
              <p>
                Append keeps the host draft and its chosen skill or workflow. Replace replaces the draft text and clears its skill or workflow.
              </p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel data-slot="run-on-cancel">
            Cancel
          </AlertDialogCancel>
          <Button
            type="button"
            variant="outline"
            data-slot="run-on-replace"
            onClick={() => onConfirm('replace')}
          >
            Replace
          </Button>
          <AlertDialogAction
            data-slot="run-on-append"
            onClick={(event) => {
              event.preventDefault()
              onConfirm('append')
            }}
          >
            Append
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
