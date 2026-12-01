import { ServerIcon } from 'lucide-react'
import { useCallback, useMemo, useRef, useState, type RefObject } from 'react'

import type { HostProjectsEntry, ProjectListEntry } from '@open-mercato/cezar-api-client'
import { hostLabelFor } from '@/api/client-core'
import { useMainHosts, useRootHostsDirectory } from '@/api/hosts'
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

import type { PendingHostArrival } from './new-task-controller'
import {
  persistDraft,
  readDraft,
  readFreshDraft,
  writeVerifiedHostDraftHandoff,
  type HostDraftHandoffMode,
} from './new-task-draft'
import type { DraftTaskSource as TaskSource } from './new-task-form'

/**
 * "Run on" host picker for the root new-task composer (spec § Architecture 5,
 * hearsay-tools/squawk#4542).
 *
 * Matches saved connected hosts whose projects carry the exact same server-computed
 * `repoIdentity` string as the selected local project. Under a host prefix, with zero saved
 * hosts, when the local project has no `repoIdentity`, or when no connected host matches, the
 * control does not render and the composer DOM stays unchanged.
 *
 * Ownership rule: the root only writes the one-shot handoff and navigates (never clearing its own
 * draft or reading any host's draft key). The host composer on arrival owns merging into its own
 * draft key and clears the root draft only after the host draft is durably stored.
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

export interface PendingLeaveBehind {
  hostId: string
  hostLabel: string
  projectId: string
  projectName: string
}

const EMPTY_TARGETS: RunOnTargets = {
  connected: [],
  unavailable: [],
  visible: false,
}

let hostNavigator: (href: string) => void = (href) => {
  window.location.assign(href)
}

let hostBackNavigator: (fallbackHref: string) => void = (fallbackHref) => {
  if (window.history.length > 1) {
    window.history.back()
  } else {
    window.location.assign(fallbackHref)
  }
}

/** Perform a full-page navigation to a remote host URL (overridable in unit tests). */
export function navigateToHost(href: string): void {
  hostNavigator(href)
}

/** Return to the root composer after cancelling a host arrival dialog (overridable in unit tests). */
export function navigateBackToRoot(fallbackHref: string): void {
  hostBackNavigator(fallbackHref)
}

/** Test seam for observing full-page host navigations without triggering jsdom navigation errors. */
export function setHostNavigatorForTests(fn: ((href: string) => void) | null): void {
  hostNavigator = fn ?? ((href) => {
    window.location.assign(href)
  })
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

/** Controller for the root composer's Run on picker and draft-handoff start. */
export function useRunOnHost(input: {
  draftProjectId: string | null
  urlProjectId: string | undefined
  localProjects: readonly ProjectListEntry[]
  bootProject: string | null | undefined
  draftText: string
  draftSource: TaskSource | null
  attachmentCount: number
  submissionPending: RefObject<boolean>
}) {
  const hostPrefixed = isHostPrefixed()
  const { savedHosts, mainHostsProjects } = useRootHostsDirectory(hostPrefixed)
  const [pendingLeaveBehind, setPendingLeaveBehind] = useState<PendingLeaveBehind | null>(null)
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

  // Live refs so confirmLeaveBehind reads the current text (including dictation added while the
  // dialog was open) and re-resolves the target against current host data.
  const draftTextRef = useRef(input.draftText)
  draftTextRef.current = input.draftText
  const targetsRef = useRef(targets)
  targetsRef.current = targets
  const { draftProjectId, urlProjectId, submissionPending } = input

  const executeMove = useCallback(
    (target: RunOnTarget) => {
      if (submissionPending.current) return
      setMoveError(null)
      const text = draftTextRef.current
      if (text.trim() !== '') {
        const rootStored = persistDraft({ ...readDraft(draftProjectId), text }, draftProjectId)
        const persisted = rootStored && writeVerifiedHostDraftHandoff(target.hostId, target.project.id, {
          text,
          rootProjectId: draftProjectId,
          rootUrlProjectId: urlProjectId ?? null,
        })
        if (!persisted) {
          setMoveError(
            `Could not move your draft to ${target.hostLabel} — browser storage is unavailable or full. Your draft was kept here.`,
          )
          return
        }
      }
      navigateToHost(hostNewTaskHref(target.hostId, target.project.id))
    },
    [draftProjectId, submissionPending, urlProjectId],
  )

  const selectHost = useCallback(
    (target: RunOnTarget) => {
      if (submissionPending.current) return
      if (input.attachmentCount > 0 || input.draftSource !== null) {
        setPendingLeaveBehind({
          hostId: target.hostId,
          hostLabel: target.hostLabel,
          projectId: target.project.id,
          projectName: target.project.name,
        })
        return
      }
      executeMove(target)
    },
    [executeMove, input.attachmentCount, input.draftSource, submissionPending],
  )

  const confirmLeaveBehind = useCallback(() => {
    if (!pendingLeaveBehind) return
    const current = pendingLeaveBehind
    setPendingLeaveBehind(null)
    if (submissionPending.current) return
    const liveTarget = targetsRef.current.connected.find(
      (entry) => entry.hostId === current.hostId && entry.project.id === current.projectId,
    )
    if (!liveTarget) {
      setMoveError(
        `Could not open ${current.hostLabel} — the host is no longer connected or no longer has a matching project.`,
      )
      return
    }
    executeMove(liveTarget)
  }, [executeMove, pendingLeaveBehind, submissionPending])

  const cancelLeaveBehind = useCallback(() => {
    setPendingLeaveBehind(null)
  }, [])

  return {
    currentProject,
    targets,
    pendingLeaveBehind,
    moveError,
    clearMoveError,
    selectHost,
    confirmLeaveBehind,
    cancelLeaveBehind,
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
  const [menuOpen, setMenuOpen] = useState(false)
  if (!targets.visible && !menuOpen) return null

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
      onOpenChange={setMenuOpen}
      onPick={(next) => {
        if (next === 'local') return
        const target = targets.connected.find((entry) => entry.value === next)
        if (target) onSelectHost(target)
      }}
      footer={<UnavailableHostRows hosts={targets.unavailable} />}
    />
  )
}

function leaveBehindSentence(
  hostLabel: string,
  attachmentCount: number,
  draftSource: TaskSource | null,
): string {
  const files = attachmentCount === 1 ? '1 attached file does' : `${attachmentCount} attached files do`
  if (attachmentCount > 0 && draftSource !== null) {
    return `Only the text moves. ${files} not move and the chosen ${draftSource.source} stays here; attach the files and choose the ${draftSource.source} again on ${hostLabel}.`
  }
  if (attachmentCount > 0) {
    return `Only the text moves. ${files} not move and must be attached again on ${hostLabel}.`
  }
  return `Only the text moves. The chosen ${draftSource?.source ?? 'skill or workflow'} stays here; choose it again on ${hostLabel}.`
}

/** Root-side dialog shown only when attached files or a chosen skill/workflow would stay behind. */
export function RunOnLeaveBehindDialog({
  pending,
  draftText,
  attachmentCount,
  draftSource,
  onCancel,
  onConfirm,
}: {
  pending: PendingLeaveBehind | null
  draftText: string
  attachmentCount: number
  draftSource: TaskSource | null
  onCancel: () => void
  onConfirm: () => void
}) {
  if (!pending) return null
  const hasText = draftText.trim() !== ''
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open) onCancel() }}>
      <AlertDialogContent data-slot="run-on-leave-behind-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {hasText ? `Move draft text to ${pending.hostLabel}?` : `Open ${pending.hostLabel}?`}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="flex flex-col gap-2.5 text-sm text-muted-foreground">
              <p>
                {hasText
                  ? `Your draft text will move to ${pending.hostLabel} (${pending.projectName}).`
                  : `Opening ${pending.hostLabel} (${pending.projectName}).`}
              </p>
              <p>{leaveBehindSentence(pending.hostLabel, attachmentCount, draftSource)}</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel data-slot="run-on-cancel">
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            data-slot="run-on-move"
            onClick={(event) => {
              event.preventDefault()
              onConfirm()
            }}
          >
            {hasText ? 'Move draft' : `Open ${pending.hostLabel}`}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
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
