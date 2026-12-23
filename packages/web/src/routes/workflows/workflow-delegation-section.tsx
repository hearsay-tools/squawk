import { useId, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { ConfiguredSpawnGrant } from '@open-mercato/cezar-api-client/contract/spawn-grant'
import { WAKE_LIMIT_DEFAULT, type WakeLimit } from '@open-mercato/cezar-api-client/contract/task-options'

import { useConfig } from '@/api/queries'
import { SegmentedControl } from '@/components/facet-filter'
import {
  DEFAULT_SPAWN_GRANT,
  FAMILY_CREATION_CAP,
  MAX_LIVE_WORKERS,
  draftToGrant,
  effectiveDepthSummary,
  grantToDraft,
  type HopKey,
  type SpawnGrantDraft,
} from '@/components/spawn-grant-draft'
import { SpawnGrantLayers } from '@/components/spawn-grant-layers'
import { Badge } from '@/components/ui/badge'
import { DisclosureSummary } from '@/components/ui/disclosure'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { WakeLimitControl, wakeLimitSummary } from '@/components/wake-limit-control'
import { useConversationsAvailability, useWorkersAvailability } from '@/lib/capabilities'

import type { Draft } from './workflows-builder-sections'

type TriStateValue = 'inherit' | 'on' | 'off'

function toTriState(value: boolean | undefined): TriStateValue {
  if (value === true) return 'on'
  if (value === false) return 'off'
  return 'inherit'
}

function fromTriState(value: string): boolean | undefined {
  if (value === 'on') return true
  if (value === 'off') return false
  return undefined
}

function delegationSummary({
  draft,
  workersVisible,
  conversationsVisible,
  previewGrant,
}: {
  draft: Draft
  workersVisible: boolean
  conversationsVisible: boolean
  previewGrant: ConfiguredSpawnGrant
}): string {
  const parts: string[] = []
  if (workersVisible && draft.allowWorkers !== undefined) {
    parts.push(draft.allowWorkers ? 'Workers on' : 'Workers off')
  }
  if (conversationsVisible && draft.allowMessaging !== undefined) {
    parts.push(draft.allowMessaging ? 'Messaging on' : 'Messaging off')
  }
  if (workersVisible && draft.spawnGrant !== undefined) {
    parts.push(effectiveDepthSummary(previewGrant))
  }
  if (draft.wakeLimit !== undefined) parts.push(wakeLimitSummary(draft.wakeLimit))
  return parts.length > 0 ? parts.join(' · ') : 'Inherits project defaults'
}

function TriStateAccessSelect({
  slot,
  label,
  value,
  projectDefault,
  onChange,
}: {
  slot: string
  label: string
  value: boolean | undefined
  projectDefault: boolean
  onChange: (value: boolean | undefined) => void
}) {
  const id = useId()
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id} className="text-xs font-medium text-foreground">
        {label}
      </Label>
      <Select value={toTriState(value)} onValueChange={(next) => onChange(fromTriState(next))}>
        <SelectTrigger id={id} aria-label={label} data-slot={slot} className="w-full bg-background">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="inherit">Inherit project default ({projectDefault ? 'On' : 'Off'})</SelectItem>
          <SelectItem value="on">On</SelectItem>
          <SelectItem value="off">Off</SelectItem>
        </SelectContent>
      </Select>
    </div>
  )
}

function OverridesNote({ workersVisible }: { workersVisible: boolean }) {
  return (
    <p className="text-xs leading-relaxed text-muted-foreground">
      Overrides apply to new root tasks started with this workflow.
      {workersVisible ? ' Sub-workers always follow their supervisor’s delegation grant.' : null}
    </p>
  )
}

function WorkflowWakeLimit({ value, project, onChange }: {
  value: WakeLimit | undefined
  project: WakeLimit | null | undefined
  onChange: (value: WakeLimit | null) => void
}) {
  return (
    <WakeLimitControl
      value={value ?? null}
      inherited={project ?? WAKE_LIMIT_DEFAULT}
      onChange={onChange}
      triggerClassName="bg-background"
    />
  )
}

function WorkflowGrantSection({
  isCustomGrant,
  customDisabled,
  effectiveAllowWorkers,
  previewGrant,
  activeGrantDraft,
  grantErrors,
  onModeChange,
  onDraftChange,
}: {
  isCustomGrant: boolean
  customDisabled: boolean
  effectiveAllowWorkers: boolean
  previewGrant: ConfiguredSpawnGrant
  activeGrantDraft: SpawnGrantDraft | null
  grantErrors: Partial<Record<HopKey, string>>
  onModeChange: (mode: 'inherit' | 'custom') => void
  onDraftChange: (next: SpawnGrantDraft) => void
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">Delegation layers</span>
        <SegmentedControl
          slot="wb-grant-mode"
          label="Delegation layers mode"
          size="touch"
          value={isCustomGrant ? 'custom' : 'inherit'}
          options={[
            { value: 'inherit', label: 'Inherit project' },
            {
              value: 'custom',
              label: 'Custom layers',
              disabled: customDisabled,
              ...(customDisabled ? { title: 'Loading project defaults…' } : {}),
            },
          ]}
          onChange={onModeChange}
        />
      </div>

      <div
        data-slot="wb-grant-summary"
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background px-3.5 py-2.5 text-xs"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-foreground">{effectiveDepthSummary(previewGrant)}</span>
          <Badge variant={isCustomGrant ? 'secondary' : 'outline'}>
            {isCustomGrant ? 'Workflow custom' : 'Project default'}
          </Badge>
        </div>
        <span className="tabular-nums text-muted-foreground">
          Family cap: {MAX_LIVE_WORKERS} live · {FAMILY_CREATION_CAP.toLocaleString()} creations
        </span>
      </div>

      {!effectiveAllowWorkers ? (
        <p data-slot="wb-workers-off-note" className="text-xs text-muted-foreground">
          Tasks using this workflow start with workers off by default. Delegation limits apply if workers are turned on for a task.
        </p>
      ) : null}

      {activeGrantDraft ? (
        <SpawnGrantLayers draft={activeGrantDraft} errors={grantErrors} onChange={onDraftChange} />
      ) : null}
    </div>
  )
}

/** `undefined` removes the key, so the workflow inherits. */
function updateOverride<K extends 'allowWorkers' | 'allowMessaging' | 'wakeLimit'>(
  setDraft: Dispatch<SetStateAction<Draft | null>>,
  key: K,
  value: Draft[K],
) {
  setDraft((current) => {
    if (current === null) return current
    if (value === undefined) {
      const next = { ...current }
      delete next[key]
      return next
    }
    return { ...current, [key]: value }
  })
}

export function useWorkflowDelegationState() {
  const [customGrantDraft, setCustomGrantDraft] = useState<SpawnGrantDraft | null>(null)
  const revisionRef = useRef(0)
  const grantErrors = customGrantDraft ? draftToGrant(customGrantDraft).errors : {}
  const hasGrantError = Object.keys(grantErrors).length > 0

  return {
    customGrantDraft,
    grantErrors,
    hasGrantError,
    snapshotRevision: () => revisionRef.current,
    reset: () => {
      revisionRef.current += 1
      setCustomGrantDraft(null)
    },
    resetIfRevision: (revision: number) => {
      if (revisionRef.current === revision) setCustomGrantDraft(null)
    },
    setAllowWorkers: (setDraft: Dispatch<SetStateAction<Draft | null>>, value: boolean | undefined) =>
      updateOverride(setDraft, 'allowWorkers', value),
    setAllowMessaging: (setDraft: Dispatch<SetStateAction<Draft | null>>, value: boolean | undefined) =>
      updateOverride(setDraft, 'allowMessaging', value),
    setWakeLimit: (setDraft: Dispatch<SetStateAction<Draft | null>>, value: WakeLimit | null) =>
      updateOverride(setDraft, 'wakeLimit', value ?? undefined),
    setGrantMode: (
      draft: Draft,
      setDraft: Dispatch<SetStateAction<Draft | null>>,
      mode: 'inherit' | 'custom',
      projectGrant: ConfiguredSpawnGrant,
    ) => {
      if (mode === 'inherit') {
        revisionRef.current += 1
        setCustomGrantDraft(null)
        setDraft((current) => {
          if (current === null) return current
          const { spawnGrant: _omit, ...rest } = current
          return rest
        })
        return
      }
      if (draft.spawnGrant !== undefined) return
      const seeded = structuredClone(projectGrant)
      revisionRef.current += 1
      setCustomGrantDraft(grantToDraft(seeded))
      setDraft((current) => (current === null ? current : { ...current, spawnGrant: seeded }))
    },
    setGrantDraft: (setDraft: Dispatch<SetStateAction<Draft | null>>, next: SpawnGrantDraft) => {
      revisionRef.current += 1
      setCustomGrantDraft(next)
      const { grant } = draftToGrant(next)
      if (grant !== undefined) {
        setDraft((current) => (current === null ? current : { ...current, spawnGrant: grant }))
      }
    },
  }
}

export interface WorkflowDelegationSectionProps {
  draft: Draft
  customGrantDraft: SpawnGrantDraft | null
  grantErrors: Partial<Record<HopKey, string>>
  onAllowWorkersChange: (value: boolean | undefined) => void
  onAllowMessagingChange: (value: boolean | undefined) => void
  onWakeLimitChange: (value: WakeLimit | null) => void
  onGrantModeChange: (mode: 'inherit' | 'custom', projectGrant: ConfiguredSpawnGrant) => void
  onGrantDraftChange: (next: SpawnGrantDraft) => void
}

/**
 * Collapsible workflow-level worker delegation, task access and wake-up limit overrides on
 * `/workflows`. Without the workers and conversations capabilities it holds the limit only.
 */
export function WorkflowDelegationSection({
  draft,
  customGrantDraft,
  grantErrors,
  onAllowWorkersChange,
  onAllowMessagingChange,
  onWakeLimitChange,
  onGrantModeChange,
  onGrantDraftChange,
}: WorkflowDelegationSectionProps) {
  const workersVisible = useWorkersAvailability() === 'available'
  const conversationsVisible = useConversationsAvailability() === 'available'
  const hasAccess = workersVisible || conversationsVisible
  const config = useConfig()

  const projectAllowWorkers = config.data?.effectiveAllowWorkers ?? true
  const projectAllowMessaging = config.data?.effectiveAllowMessaging ?? true
  const projectGrant = config.data?.effectiveSpawnGrant ?? DEFAULT_SPAWN_GRANT
  const effectiveAllowWorkers = draft.allowWorkers ?? projectAllowWorkers
  const customGrant = draft.spawnGrant
  const activeGrantDraft = customGrant ? (customGrantDraft ?? grantToDraft(customGrant)) : null
  const previewGrant = customGrant
    ? (activeGrantDraft ? draftToGrant(activeGrantDraft).grant : undefined) ?? customGrant
    : projectGrant
  const summary = delegationSummary({ draft, workersVisible, conversationsVisible, previewGrant })

  return (
    <section
      data-slot="wb-delegation"
      data-reports-dirty=""
      className="min-w-0 rounded-xl border border-border bg-card"
    >
      <details data-slot="wb-delegation-details" className="min-w-0">
        <DisclosureSummary
          data-slot="wb-delegation-toggle"
          className="min-h-tap w-full rounded-xl px-5 py-3 text-sm font-medium text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2">
            <span>{hasAccess ? 'Worker delegation & access' : 'Task limits'}</span>
            <span data-slot="wb-delegation-summary" className="text-xs font-normal text-muted-foreground">
              {summary}
            </span>
          </span>
        </DisclosureSummary>

        <div className="flex flex-col gap-4 border-t border-border px-5 py-4">
          <OverridesNote workersVisible={workersVisible} />

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {workersVisible ? (
              <TriStateAccessSelect
                slot="wb-allow-workers"
                label="Allow Squawk workers"
                value={draft.allowWorkers}
                projectDefault={projectAllowWorkers}
                onChange={onAllowWorkersChange}
              />
            ) : null}

            {conversationsVisible ? (
              <TriStateAccessSelect
                slot="wb-allow-messaging"
                label="Allow task messaging"
                value={draft.allowMessaging}
                projectDefault={projectAllowMessaging}
                onChange={onAllowMessagingChange}
              />
            ) : null}

            <WorkflowWakeLimit value={draft.wakeLimit} project={config.data?.wakeLimit} onChange={onWakeLimitChange} />
          </div>

          {workersVisible ? (
            <WorkflowGrantSection
              isCustomGrant={customGrant !== undefined}
              customDisabled={customGrant === undefined && config.isPending}
              effectiveAllowWorkers={effectiveAllowWorkers}
              previewGrant={previewGrant}
              activeGrantDraft={activeGrantDraft}
              grantErrors={grantErrors}
              onModeChange={(mode) => onGrantModeChange(mode, projectGrant)}
              onDraftChange={onGrantDraftChange}
            />
          ) : null}
        </div>
      </details>
    </section>
  )
}
