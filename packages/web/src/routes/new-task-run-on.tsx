import { ServerIcon } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'

import type { HostProjectsEntry, ProjectListEntry } from '@open-mercato/cezar-api-client'
import { useRootHostsDirectory } from '@/api/hosts'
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
import { hostNewTaskHref, isHostPrefixed } from '@/lib/host-context'
import { orderHosts } from '@/lib/host-state'

import {
  readRemoteHostDraftText,
  writeVerifiedHostDraftHandoff,
  type HostDraftHandoffMode,
} from './new-task-draft'

/**
 * "Run on" host picker for the root new-task composer (spec § Architecture 5,
 * hearsay-tools/squawk#4542).
 *
 * Matches saved connected hosts whose projects carry the exact same server-computed
 * `repoIdentity` string as the selected local project. Under a host prefix, with zero saved
 * hosts, when the local project has no `repoIdentity`, or when no connected host matches, the
 * control does not render and the composer DOM stays unchanged.
 */

export interface RunOnTarget {
  /** Composite menu value (`<encodedHostId>:<encodedProjectId>`). */
  value: string
  hostId: string
  hostLabel: string
  project: ProjectListEntry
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

export interface PendingRunOnConfirm {
  target: RunOnTarget
  existingHostDraft: string
  attachmentCount: number
  draftText: string
}

const EMPTY_TARGETS: RunOnTargets = {
  connected: [],
  unavailable: [],
  visible: false,
}

let hostNavigator: (href: string) => void = (href) => {
  window.location.assign(href)
}

/** Perform a full-page navigation to a remote host URL (overridable in unit tests). */
export function navigateToHost(href: string): void {
  hostNavigator(href)
}

/** Test seam for observing full-page host navigations without triggering jsdom navigation errors. */
export function setHostNavigatorForTests(fn: ((href: string) => void) | null): void {
  hostNavigator = fn ?? ((href) => {
    window.location.assign(href)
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
  currentProject: ProjectListEntry | undefined,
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

/** Controller for the root composer's Run on picker and draft-move flow. */
export function useRunOnHost(input: {
  urlProjectId: string | undefined
  localProjects: readonly ProjectListEntry[]
  bootProject: string | null | undefined
  draftText: string
  attachmentCount: number
  onClearMoved: () => void
}) {
  const hostPrefixed = isHostPrefixed()
  const { savedHosts, mainHostsProjects } = useRootHostsDirectory(hostPrefixed)
  const [pendingConfirm, setPendingConfirm] = useState<PendingRunOnConfirm | null>(null)
  const [moveError, setMoveError] = useState<string | null>(null)
  const clearMoveError = useCallback(() => setMoveError(null), [])

  const activeProjectId = input.urlProjectId ?? input.bootProject ?? mainHostsProjects.data?.local.bootProject ?? undefined
  const localPool = input.localProjects.length > 0
    ? input.localProjects
    : (mainHostsProjects.data?.local.projects ?? [])
  const currentProject = useMemo(
    () => (activeProjectId ? localPool.find((project) => project.id === activeProjectId) : undefined),
    [activeProjectId, localPool],
  )
  const targets = useMemo(
    () => (hostPrefixed ? EMPTY_TARGETS : resolveRunOnTargets(currentProject, savedHosts)),
    [hostPrefixed, currentProject, savedHosts],
  )

  const { onClearMoved } = input

  const executeMove = useCallback(
    (target: RunOnTarget, text: string, mode: HostDraftHandoffMode, confirmedOverwrite: boolean) => {
      setMoveError(null)
      if (text.trim() !== '') {
        const persisted = writeVerifiedHostDraftHandoff(target.hostId, target.project.id, {
          text,
          mode,
          confirmedOverwrite,
        })
        if (!persisted) {
          setMoveError(
            `Could not move your draft to ${target.hostLabel} — browser storage is unavailable or full. Your draft was kept here.`,
          )
          return
        }
        onClearMoved()
      }
      navigateToHost(hostNewTaskHref(target.hostId, target.project.id))
    },
    [onClearMoved],
  )

  const selectHost = useCallback(
    (target: RunOnTarget) => {
      const text = input.draftText
      const hasText = text.trim() !== ''
      const attachments = input.attachmentCount
      if (!hasText && attachments === 0) {
        executeMove(target, '', 'replace', false)
        return
      }
      const existingHostDraft = hasText ? readRemoteHostDraftText(target.hostId, target.project.id) : ''
      if (existingHostDraft.trim() !== '' || attachments > 0) {
        setPendingConfirm({
          target,
          existingHostDraft,
          attachmentCount: attachments,
          draftText: hasText ? text : '',
        })
        return
      }
      executeMove(target, text, 'replace', false)
    },
    [executeMove, input.attachmentCount, input.draftText],
  )

  const confirmMove = useCallback(
    (mode: HostDraftHandoffMode) => {
      if (!pendingConfirm) return
      const current = pendingConfirm
      setPendingConfirm(null)
      executeMove(
        current.target,
        current.draftText,
        mode,
        mode === 'replace' && current.existingHostDraft.trim() !== '',
      )
    },
    [executeMove, pendingConfirm],
  )

  const cancelMove = useCallback(() => {
    setPendingConfirm(null)
  }, [])

  return {
    currentProject,
    targets,
    pendingConfirm,
    moveError,
    clearMoveError,
    selectHost,
    confirmMove,
    cancelMove,
  }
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

/** The shared `PickerPill` host selector in the root composer's `AgentOptions` row. */
export function RunOnPill({
  targets,
  currentProject,
  disabled = false,
  onSelectHost,
}: {
  targets: RunOnTargets
  currentProject: ProjectListEntry | undefined
  disabled?: boolean
  onSelectHost: (target: RunOnTarget) => void
}) {
  if (!targets.visible) return null

  const localDesc = projectOptionDesc(currentProject)
  const options = [
    {
      value: 'local',
      label: 'This server',
      ...(localDesc ? { desc: localDesc } : {}),
    },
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
      fieldLabel
      slot="run-on-pill"
      ariaLabel="Run on"
      label="This server"
      value="local"
      disabled={disabled}
      options={options}
      onPick={(next) => {
        if (next === 'local') return
        const target = targets.connected.find((entry) => entry.value === next)
        if (target) onSelectHost(target)
      }}
      footer={<UnavailableHostRows hosts={targets.unavailable} />}
    />
  )
}

/** Confirmation dialog when the target host already holds an unsent draft or attachments are staged. */
export function RunOnConfirmDialog({
  pending,
  onCancel,
  onConfirm,
}: {
  pending: PendingRunOnConfirm | null
  onCancel: () => void
  onConfirm: (mode: HostDraftHandoffMode) => void
}) {
  if (!pending) return null
  const { target, existingHostDraft, attachmentCount, draftText } = pending
  const hasExisting = existingHostDraft.trim() !== ''
  const hasText = draftText.trim() !== ''
  const attachmentLabel = attachmentCount === 1 ? '1 attached file does' : `${attachmentCount} attached files do`

  return (
    <AlertDialog open onOpenChange={(open) => { if (!open) onCancel() }}>
      <AlertDialogContent data-slot="run-on-confirm-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {hasExisting
              ? `Move draft to ${target.hostLabel}?`
              : hasText
                ? `Move draft text to ${target.hostLabel}?`
                : `Open ${target.hostLabel}?`}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="flex flex-col gap-2.5 text-sm text-muted-foreground">
              {hasExisting ? (
                <>
                  <p>
                    <span className="font-medium text-foreground">{target.hostLabel}</span> already has an unsent draft
                    for <span className="font-medium text-foreground">{target.project.name}</span>.
                  </p>
                  <blockquote
                    data-slot="run-on-existing-draft"
                    className="max-h-24 overflow-y-auto rounded-md border border-border bg-muted/50 px-3 py-2 text-xs whitespace-pre-wrap break-words text-foreground"
                  >
                    {existingHostDraft}
                  </blockquote>
                  <p>
                    Only the draft text moves.{' '}
                    {attachmentCount > 0
                      ? `${attachmentLabel} not move and must be attached again on ${target.hostLabel}.`
                      : 'Attached files do not move and must be attached again on the host.'}
                  </p>
                </>
              ) : (
                <p>
                  {hasText
                    ? `Your draft text will move to ${target.hostLabel} (${target.project.name}). `
                    : `Opening ${target.hostLabel} (${target.project.name}). `}
                  {attachmentLabel} not move and must be attached again on {target.hostLabel}.
                </p>
              )}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel data-slot="run-on-cancel" onClick={onCancel}>
            Cancel
          </AlertDialogCancel>
          {hasExisting ? (
            <>
              <Button
                type="button"
                variant="outline"
                data-slot="run-on-append"
                onClick={() => onConfirm('append')}
              >
                Append
              </Button>
              <AlertDialogAction data-slot="run-on-replace" onClick={() => onConfirm('replace')}>
                Replace
              </AlertDialogAction>
            </>
          ) : (
            <AlertDialogAction data-slot="run-on-move" onClick={() => onConfirm('replace')}>
              {hasText ? 'Move draft' : `Open ${target.hostLabel}`}
            </AlertDialogAction>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
