import { SettingsSelect } from './settings-select'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { GaugeIcon } from '@/components/design-icons'

import { Link } from 'react-router'

import { putWorkspaceConfig } from '@/api/client'
import { useWorkspaceConfig, workspaceQueryKeys } from '@/api/queries'
import type { SetWorkspaceConfigInput, WorkspaceConfigResponse } from '@open-mercato/cezar-api-client'
import { CenteredState } from '@/components/centered-state'
import { Switch } from '@/components/ui/switch'
import { toast } from '@/components/ui/toaster'
import { useSavedDraft } from '@/lib/saved-draft'
import { SETTINGS_LABEL_CLASS, SettingsField } from './settings-field'
import { useSavedCue } from './save-cue'
import { useSettingsDraft } from './settings-save-bar'

/**
 * Global settings → Resources: how hard the MACHINE works. `maxParallel` caps concurrent tasks
 * across every project (the workspace semaphore holds the rest); `memoryLimitMb` is the
 * per-task ceiling the engine enforces by pausing a task that crosses it and letting the queue
 * advance (#memory-guard).
 *
 * Both are workspace-level since the multi-project split (spec §"Resource governance"): they
 * protect the host, not a repo, so they live in `~/.cezar/config.json` and persist through
 * `PUT /api/workspace/config` — the merged answer lands straight in the workspace config query,
 * and the server refreshes the shared semaphore so a change takes effect without a restart.
 * Leftover per-repo `maxParallel`/`memoryLimitMb` keys were imported once by Migration 001 and
 * are ignored afterwards; this section deliberately no longer writes them.
 *
 * Worktree retention stayed behind in the PROJECT settings (worktrees-section.tsx) — it sizes
 * one repo's own worktree pool, which is a property of the repo.
 */

const MAX_PARALLEL_MIN = 1
const MAX_PARALLEL_MAX = 16
const MAX_MONITORING_MAX = 16
const WAKE_INTERVAL_MIN = 1
const WAKE_INTERVAL_MAX = 60
/** Below this a limit would pause almost any real agent immediately — reject it as a footgun. */
const MEMORY_MIN_MB = 256

export function ResourcesSection() {
  const config = useWorkspaceConfig()

  if (config.isPending) {
    return (
      <p data-slot="resources-loading" className="p-4 text-[13px] text-soft-foreground md:p-6">
        Loading resource settings…
      </p>
    )
  }
  if (config.isError) {
    return (
      <CenteredState
        icon={<GaugeIcon />}
        tone="danger"
        title="Resource settings did not load"
        subtitle={config.error.message}
        heading="h2"
      />
    )
  }
  return <ResourcesForm config={config.data} />
}

function ResourcesForm({ config }: { config: WorkspaceConfigResponse }) {
  const queryClient = useQueryClient()

  const save = useMutation({
    mutationFn: (patch: SetWorkspaceConfigInput) => putWorkspaceConfig(patch),
    onSuccess: (result) => queryClient.setQueryData(workspaceQueryKeys.config, result),
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
  })

  // Each instant control has its own `Saved` cue, so the cue sits beside what changed.
  const parallelCue = useSavedCue()
  const monitoringCue = useSavedCue()
  const wakeModeCue = useSavedCue()
  const autoResumeCue = useSavedCue()
  const composerCue = useSavedCue()
  const saveNow = (patch: SetWorkspaceConfigInput, flash: () => void) => save.mutate(patch, { onSuccess: flash })

  // The wake switch saves on change; the interval it reveals is a typed draft for the save bar.
  const configuredWake = config.resources.monitoringWakeIntervalMinutes ?? null
  const wakeMode: 'park' | 'interval' = configuredWake === null ? 'park' : 'interval'
  const [wakeInterval, setWakeInterval] = useSavedDraft(String(configuredWake ?? 5))
  const wakeNum = Number(wakeInterval)
  const wakeInvalid = !Number.isInteger(wakeNum) || wakeNum < WAKE_INTERVAL_MIN || wakeNum > WAKE_INTERVAL_MAX
  const showInvalid = wakeMode === 'interval' && wakeInvalid
  const setWakeMode = (mode: 'park' | 'interval') => saveNow(
    { resources: { monitoringWakeIntervalMinutes: mode === 'park' ? null : wakeInvalid ? 5 : wakeNum } },
    wakeModeCue.flash,
  )
  useSettingsDraft({
    dirty: configuredWake !== null && wakeInterval !== String(configuredWake),
    invalid: wakeInvalid,
    save: () => save.mutateAsync({ resources: { monitoringWakeIntervalMinutes: wakeNum } }),
    discard: () => setWakeInterval(String(configuredWake ?? 5)),
  })
  // Shipped ON: a server that predates the key answers without it, and reading that as "off"
  // would silently disable the feature on the one client that cannot tell the difference.
  const autoResume = config.resources.autoResumeOnUsageLimit ?? true
  const saveAutoResume = (on: boolean) => saveNow({ resources: { autoResumeOnUsageLimit: on } }, autoResumeCue.flash)

  // Memory is typed — an empty field means "no limit".
  const savedMemory = config.resources.memoryLimitMb ? String(config.resources.memoryLimitMb) : ''
  const [memory, setMemory] = useSavedDraft(savedMemory)
  const memoryNum = memory.trim() === '' ? 0 : Number(memory)
  const memoryInvalid =
    memory.trim() !== '' && (!Number.isInteger(memoryNum) || memoryNum < MEMORY_MIN_MB)
  const memorySaved = (config.resources.memoryLimitMb ?? 0) === (memoryInvalid ? -1 : memoryNum)
  useSettingsDraft({
    dirty: !memorySaved,
    invalid: memoryInvalid,
    // 0, not null: the workspace schema's "no limit" IS 0 (`memoryLimitMb: null` is also
    // accepted, but the route's nullable field means "clear", and clearing to the default
    // would be a different value than the user asked for).
    save: () => save.mutateAsync({ resources: { memoryLimitMb: memoryNum === 0 ? null : memoryNum } }),
    discard: () => setMemory(savedMemory),
  })
  const composerDefaults = config.composerDefaults ?? {
    autonomous: null,
    worktree: null,
    inheritedAutonomous: 'source-dependent' as const,
    inheritedWorktree: true,
  }
  const saveComposerDefault = (
    key: 'autonomous' | 'worktree',
    value: string,
  ) => saveNow({
    composerDefaults: { [key]: value === 'inherit' ? null : value === 'on' },
  }, composerCue.flash)

  return (
    <div
      data-slot="resources-section"
      className="mx-auto flex w-full max-w-2xl flex-col gap-7 p-4 pb-[calc(90px+env(safe-area-inset-bottom))] md:p-6 md:pb-6"
    >
      <MaxParallelField
        maxParallel={config.resources.maxParallel}
        onSelect={(n) => saveNow({ resources: { maxParallel: n } }, parallelCue.flash)}
        disabled={save.isPending}
        saved={parallelCue.saved}
      />

      <MaxMonitoringField
        maxParallel={config.resources.maxParallel}
        maxMonitoringSessions={config.resources.maxMonitoringSessions}
        onSelect={(n) => saveNow({ resources: { maxMonitoringSessions: n } }, monitoringCue.flash)}
        disabled={save.isPending}
        saved={monitoringCue.saved}
      />

      <WakeField
        wakeMode={wakeMode}
        setWakeMode={setWakeMode}
        wakeInterval={wakeInterval}
        setWakeInterval={setWakeInterval}
        showInvalid={showInvalid}
        saved={wakeModeCue.saved}
        saveIsPending={save.isPending}
      />

      <SettingsField
        title="Auto-resume after a usage limit"
        hint="Resumes eligible tasks at the reset time the provider reports. Saves automatically."
        saved={autoResumeCue.saved}
      >
        <Switch
          aria-label="Auto-resume after a usage limit"
          data-slot="resources-auto-resume"
          checked={autoResume}
          disabled={save.isPending}
          onCheckedChange={saveAutoResume}
        />
      </SettingsField>

      <MemoryField
        memory={memory}
        setMemory={setMemory}
        memoryInvalid={memoryInvalid}
        saveIsPending={save.isPending}
      />

      <ComposerDefaultsField
        composerDefaults={composerDefaults}
        saveComposerDefault={saveComposerDefault}
        saveIsPending={save.isPending}
        saved={composerCue.saved}
      />
    </div>
  )
}

/** The "Max parallel tasks" workspace select plus its per-project-limits link. */
function MaxParallelField({
  maxParallel,
  onSelect,
  disabled,
  saved,
}: {
  maxParallel: number
  onSelect: (n: number) => void
  disabled: boolean
  saved: boolean
}) {
  return (
    <SettingsField
      title="Max parallel tasks"
      hint="Limits how many tasks run at once. Saves automatically."
      saved={saved}
    >
      <SettingsSelect
        aria-label="Max parallel tasks"
        data-slot="resources-max-parallel"
        value={maxParallel}
        disabled={disabled}
        onChange={(event) => onSelect(Number(event.target.value))}
        className="block w-28 rounded-md border border-input bg-card px-3 py-1.5 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
      >
        {Array.from({ length: MAX_PARALLEL_MAX - MAX_PARALLEL_MIN + 1 }, (_, i) => i + MAX_PARALLEL_MIN).map(
          (n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ),
        )}
      </SettingsSelect>
      <p className="text-xs text-muted-foreground">
        Need a different limit for one project?{' '}
        <Link
          to="/settings/global/projects"
          data-slot="resources-project-limits-link"
          className="font-medium text-link-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
        >
          Configure per-project limits
        </Link>
        .
      </p>
    </SettingsField>
  )
}

/** The "Extra monitoring sessions" select and its capacity summary over the two pools. */
function MaxMonitoringField({
  maxParallel,
  maxMonitoringSessions,
  onSelect,
  disabled,
  saved,
}: {
  maxParallel: number
  maxMonitoringSessions: number | undefined
  onSelect: (n: number) => void
  disabled: boolean
  saved: boolean
}) {
  return (
    <SettingsField
      title="Extra monitoring sessions"
      hint="Extra slots reserved for monitoring sessions. Saves automatically."
      saved={saved}
    >
      <SettingsSelect
        aria-label="Extra monitoring sessions"
        data-slot="resources-max-monitoring"
        value={maxMonitoringSessions ?? 2}
        disabled={disabled}
        onChange={(event) => onSelect(Number(event.target.value))}
        className="block w-28 rounded-md border border-input bg-card px-3 py-1.5 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
      >
        {Array.from({ length: MAX_MONITORING_MAX + 1 }, (_, n) => (
          <option key={n} value={n}>{n}</option>
        ))}
      </SettingsSelect>
      <p className="text-xs text-muted-foreground">
        Capacity: {maxParallel} active + {maxMonitoringSessions ?? 2} monitoring. 0 shares the active slots.
      </p>
    </SettingsField>
  )
}

/** The monitoring wake-up field: parked by default, an explicit interval when switched on
 *  (checked). The switch saves on change; the interval goes through the save bar. */
function WakeField({
  wakeMode,
  setWakeMode,
  wakeInterval,
  setWakeInterval,
  showInvalid,
  saved,
  saveIsPending,
}: {
  wakeMode: 'park' | 'interval'
  setWakeMode: (mode: 'park' | 'interval') => void
  wakeInterval: string
  setWakeInterval: (value: string) => void
  showInvalid: boolean
  saved: boolean
  saveIsPending: boolean
}) {
  return (
    <SettingsField
      title="Monitoring wake-up"
      hint="Wake monitoring sessions periodically."
      saved={saved}
    >
      <div data-reports-dirty="" className="settings-resource-controls flex flex-wrap items-center gap-2">
        <Switch
          aria-label="Monitoring wake-up"
          data-slot="resources-monitoring-wake-mode"
          checked={wakeMode === 'interval'}
          disabled={saveIsPending}
          onCheckedChange={(enabled) => setWakeMode(enabled ? 'interval' : 'park')}
        />
        {wakeMode === 'interval' ? (
          <>
            <label htmlFor="monitoring-wake-interval" className={`w-full ${SETTINGS_LABEL_CLASS}`}>Wake interval</label>
            <input
              id="monitoring-wake-interval"
              type="number"
              min={WAKE_INTERVAL_MIN}
              max={WAKE_INTERVAL_MAX}
              aria-label="Wake interval in minutes"
              data-slot="resources-monitoring-wake-interval"
              value={wakeInterval}
              disabled={saveIsPending}
              onChange={(event) => setWakeInterval(event.target.value)}
              className="block rounded-md border border-input bg-card px-3 py-1.5 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
            />
            <span className="text-xs text-muted-foreground">minutes</span>
          </>
        ) : null}
      </div>
      {showInvalid ? (
        <p data-slot="resources-monitoring-wake-invalid" className="text-xs text-danger">Enter a whole number from 1 to 60 minutes.</p>
      ) : null}
    </SettingsField>
  )
}

/** The per-task memory limit field: a blank input means "no limit". */
function MemoryField({
  memory,
  setMemory,
  memoryInvalid,
  saveIsPending,
}: {
  memory: string
  setMemory: (value: string) => void
  memoryInvalid: boolean
  saveIsPending: boolean
}) {
  return (
    <SettingsField
      title="Per-task memory limit"
      hint="Applies to newly started tasks. Leave blank for no limit."
    >
      <div data-reports-dirty="" className="settings-resource-controls flex flex-wrap items-center gap-2">
        <input
          type="number"
          inputMode="numeric"
          min={MEMORY_MIN_MB}
          step={256}
          aria-label="Per-task memory limit in MiB"
          data-slot="resources-memory-limit"
          value={memory}
          disabled={saveIsPending}
          placeholder="no limit"
          onChange={(event) => setMemory(event.target.value)}
          className="block rounded-md border border-input bg-card px-3 py-1.5 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
        />
        <span className="text-xs text-muted-foreground">MiB</span>
      </div>
      {memoryInvalid ? (
        <p data-slot="resources-memory-invalid" className="text-xs text-danger">
          Enter a whole number of at least {MEMORY_MIN_MB} MiB, or leave empty for no limit.
        </p>
      ) : null}
    </SettingsField>
  )
}

/** The tri-state select value for a nullable boolean default: null means "inherit". */
function triStateValue(value: boolean | null): 'inherit' | 'on' | 'off' {
  return value === null ? 'inherit' : value ? 'on' : 'off'
}

/** The "New task defaults" field: the autonomous and worktree tri-state selects with their
 *  inherited-value captions. */
function ComposerDefaultsField({
  composerDefaults,
  saveComposerDefault,
  saveIsPending,
  saved,
}: {
  composerDefaults: NonNullable<WorkspaceConfigResponse['composerDefaults']>
  saveComposerDefault: (key: 'autonomous' | 'worktree', value: string) => void
  saveIsPending: boolean
  saved: boolean
}) {
  return (
    <SettingsField
      title="New task defaults"
      hint="Apply to new tasks unless overridden."
      saved={saved}
    >
      <div className="grid gap-4 sm:grid-cols-2" data-slot="resources-composer-defaults">
        <label className="grid gap-1.5 text-sm sm:grid-cols-1">
          <span className={SETTINGS_LABEL_CLASS}>Autonomous by default</span>
          <SettingsSelect
            aria-label="Autonomous by default"
            value={triStateValue(composerDefaults.autonomous)}
            disabled={saveIsPending}
            onChange={(event) => saveComposerDefault('autonomous', event.target.value)}
            className="rounded-md border border-input bg-card px-3 py-1.5 shadow-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            <option value="inherit">Inherit environment</option>
            <option value="on">On</option>
            <option value="off">Off</option>
          </SettingsSelect>
          <span className="text-xs text-muted-foreground">
            Inherited: {composerDefaults.inheritedAutonomous === 'source-dependent'
              ? 'Source-dependent — skills on, workflows off'
              : composerDefaults.inheritedAutonomous ? 'On' : 'Off'}
          </span>
        </label>
        <label className="grid gap-1.5 text-sm sm:grid-cols-1">
          <span className={SETTINGS_LABEL_CLASS}>Use a worktree by default</span>
          <SettingsSelect
            aria-label="Use a worktree by default"
            value={triStateValue(composerDefaults.worktree)}
            disabled={saveIsPending}
            onChange={(event) => saveComposerDefault('worktree', event.target.value)}
            className="rounded-md border border-input bg-card px-3 py-1.5 shadow-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            <option value="inherit">Inherit environment</option>
            <option value="on">On</option>
            <option value="off">Off</option>
          </SettingsSelect>
          <span className="text-xs text-muted-foreground">
            Inherited: {composerDefaults.inheritedWorktree ? 'On' : 'Off'}
          </span>
        </label>
      </div>
      <p className="text-xs text-muted-foreground">
        Interactive skills may recommend both off. Multi-step and parallel runs remain isolated. Saves automatically.
      </p>
    </SettingsField>
  )
}
