import { useCallback, useId, useState } from 'react'
import {
  Badge,
  Button,
  ImplicitSubmit,
  SettingsField,
  Switch,
  pluginApiRequest,
  sameJson,
  toast,
  useConfig,
  useInvalidateCockpitQueries,
  useSavedCue,
  useSavedDraft,
  useSettingsDraft,
  type PluginComponentProps,
} from '@hearsay-tools/squawk/cockpit-kit'
import type { ConfigResponse, SetConfigInput } from '@hearsay-tools/squawk/plugin/contract/workspace'
import { LayerCard } from './layer-card'
import {
  DEFAULT_SPAWN_GRANT,
  FAMILY_CREATION_CAP,
  MAX_LIVE_WORKERS,
  draftToGrant,
  effectiveDepthSummary,
  grantToDraft,
  hopAllowsSpawning,
  isDefaultSpawnGrant,
  sameSpawnGrant,
  updateHopKinds,
  updateHopLive,
  type HopKey,
  type WorkspaceKindsChoice,
} from './workers-draft'

export function WorkersSettingsSection({ projectId }: PluginComponentProps) {
  const config = useConfig(projectId ?? undefined)
  if (!projectId) return null
  if (!config.data) {
    if (config.isPending) {
      return (
        <p role="status" data-slot="workers-settings-loading" className="text-[13px] text-muted-foreground">
          Loading worker settings…
        </p>
      )
    }
    return (
      <div role="alert" data-slot="workers-settings-error" className="flex flex-wrap items-center gap-3 text-sm text-danger">
        <span>Could not load worker settings{config.error ? `: ${config.error.message}` : '.'}</span>
        <Button type="button" size="sm" variant="outline" onClick={() => void config.refetch()}>
          Retry
        </Button>
      </div>
    )
  }
  return (
    <WorkersSettingsForm
      key={projectId}
      projectId={projectId}
      config={config.data}
      refreshError={config.isError ? (config.error?.message || 'Could not refresh worker settings.') : undefined}
      onRetry={() => void config.refetch()}
    />
  )
}

function WorkersSettingsForm({
  projectId,
  config,
  refreshError,
  onRetry,
}: {
  projectId: string
  config: ConfigResponse
  refreshError?: string | undefined
  onRetry: () => void
}) {
  const invalidate = useInvalidateCockpitQueries()
  const allowCue = useSavedCue()
  const resetCue = useSavedCue()
  const allowHintId = useId()
  const [pendingAllow, setPendingAllow] = useState<boolean | undefined>(undefined)
  const [savingGrant, setSavingGrant] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [saveError, setSaveError] = useState('')

  const [ack, setAck] = useState<{ base: ConfigResponse; value: ConfigResponse } | null>(null)
  const activeConfig = ack && ack.base === config ? ack.value : config

  const configPath = `/p/${encodeURIComponent(projectId)}/config`
  const putProjectConfig = useCallback(
    async (body: SetConfigInput) => {
      const updated = await pluginApiRequest<ConfigResponse>(configPath, {
        scope: 'workspace',
        method: 'PUT',
        body,
      })
      setAck({ base: config, value: updated })
      await invalidate('config')
      return updated
    },
    [config, configPath, invalidate],
  )

  const effectiveAllowWorkers = pendingAllow ?? activeConfig.effectiveAllowWorkers
  async function handleAllowToggle(next: boolean) {
    setPendingAllow(next)
    try {
      await putProjectConfig({ allowWorkers: next })
      allowCue.flash()
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save worker settings.', { tone: 'danger' })
    } finally {
      setPendingAllow(undefined)
    }
  }

  const savedDraft = grantToDraft(activeConfig.effectiveSpawnGrant)
  const [draft, setDraft] = useSavedDraft(savedDraft, sameJson)
  const { grant: candidateGrant, errors } = draftToGrant(draft)
  const invalid = Object.keys(errors).length > 0
  const dirty = invalid || (candidateGrant !== undefined && !sameSpawnGrant(candidateGrant, activeConfig.effectiveSpawnGrant))
  const busy = savingGrant || resetting

  const saveSpawnGrant = useCallback(async () => {
    if (!candidateGrant) return
    setSavingGrant(true)
    setSaveError('')
    try {
      const payload = isDefaultSpawnGrant(candidateGrant) ? null : candidateGrant
      const updated = await putProjectConfig({ spawnGrant: payload })
      setDraft(grantToDraft(updated.effectiveSpawnGrant))
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not save delegation limits.'
      setSaveError(message)
      throw error
    } finally {
      setSavingGrant(false)
    }
  }, [candidateGrant, putProjectConfig, setDraft])

  const discardSpawnGrant = useCallback(() => {
    setDraft(savedDraft)
    setSaveError('')
  }, [savedDraft, setDraft])

  useSettingsDraft({
    dirty,
    invalid,
    busy,
    save: saveSpawnGrant,
    discard: discardSpawnGrant,
  })

  async function handleResetDefaults() {
    setResetting(true)
    setSaveError('')
    try {
      await putProjectConfig({ spawnGrant: null })
      setDraft(grantToDraft(DEFAULT_SPAWN_GRANT))
      resetCue.flash()
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not reset delegation limits.', { tone: 'danger' })
    } finally {
      setResetting(false)
    }
  }

  const editKinds = (key: HopKey, next: WorkspaceKindsChoice) => {
    setDraft((prev) => updateHopKinds(prev, key, next))
    setSaveError('')
  }
  const editLive = (key: HopKey, next: string) => {
    setDraft((prev) => updateHopLive(prev, key, next))
    setSaveError('')
  }

  const hop2Blocked = !hopAllowsSpawning(draft.hop1)
  const hop3Blocked = hop2Blocked || !hopAllowsSpawning(draft.hop2)
  const previewGrant = candidateGrant ?? activeConfig.effectiveSpawnGrant
  const hasCustomOverride = activeConfig.spawnGrant !== null

  return (
    <form
      data-slot="workers-settings-section"
      className="flex flex-col gap-6"
      onSubmit={(event) => {
        event.preventDefault()
        if (dirty && !invalid && !busy) void saveSpawnGrant()
      }}
    >
      <ImplicitSubmit />

      {refreshError ? (
        <div
          role="alert"
          data-slot="workers-refresh-error"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background px-3.5 py-2.5 text-xs text-danger"
        >
          <span>Could not refresh worker settings: {refreshError}</span>
          <Button type="button" size="sm" variant="outline" onClick={onRetry}>
            Retry
          </Button>
        </div>
      ) : null}

      <SettingsField
        slot="workers-allow-field"
        title="Allow Squawk workers"
        hint="Allow new tasks in this project to start and supervise Squawk workers by default."
        hintId={allowHintId}
        saved={allowCue.saved}
        more="Applies to newly created tasks. Per-task flags (--workers / --no-workers), the New Task form, and automations can override this default. Native subagents are unaffected."
        toggle={
          <Switch
            aria-label="Allow Squawk workers"
            aria-describedby={allowHintId}
            data-slot="workers-allow-switch"
            checked={effectiveAllowWorkers}
            disabled={pendingAllow !== undefined}
            onCheckedChange={(checked) => void handleAllowToggle(checked)}
          />
        }
      />

      <SettingsField
        slot="workers-spawn-grant-field"
        wide
        reportsDirty
        title="Delegation layers"
        hint="Configure workspace kinds and concurrent worker caps for each delegation hop (up to 3 hops / 4 task layers)."
        saved={resetCue.saved}
        more={`Hard ceilings still apply across the whole task family: at most ${MAX_LIVE_WORKERS} live workers and ${FAMILY_CREATION_CAP.toLocaleString()} total creations per family. Changes apply to newly created root tasks.`}
        action={
          hasCustomOverride ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-action="workers-reset-defaults"
              disabled={busy}
              onClick={() => void handleResetDefaults()}
            >
              Reset to defaults
            </Button>
          ) : null
        }
      >
        <div className="flex flex-col gap-3">
          <div
            data-slot="workers-grant-summary"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background px-3.5 py-2.5 text-xs"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-foreground">{effectiveDepthSummary(previewGrant)}</span>
              <Badge variant={hasCustomOverride ? 'secondary' : 'outline'}>
                {hasCustomOverride ? 'Custom' : 'Built-in default'}
              </Badge>
            </div>
            <span className="tabular-nums text-muted-foreground">
              Family cap: {MAX_LIVE_WORKERS} live · {FAMILY_CREATION_CAP.toLocaleString()} creations
            </span>
          </div>

          {!effectiveAllowWorkers ? (
            <p data-slot="workers-off-note" className="text-xs text-muted-foreground">
              New tasks start with workers off by default. These delegation limits apply when a task explicitly enables workers.
            </p>
          ) : null}

          <div className="flex flex-col gap-3">
            <LayerCard
              hopKey="hop1"
              stepLabel="Hop 1"
              title="Root → L1 workers"
              description="Direct workers a root task can start (default: isolated worktree & shared workspace, up to 32 live)."
              hop={draft.hop1}
              parentBlocked={false}
              disabled={busy}
              error={errors.hop1}
              onKindsChange={(next) => editKinds('hop1', next)}
              onLiveChange={(next) => editLive('hop1', next)}
            />
            <LayerCard
              hopKey="hop2"
              stepLabel="Hop 2"
              title="L1 → L2 sub-workers"
              description="Sub-workers each Level 1 worker can start (default: shared workspace only, 1 live at a time)."
              hop={draft.hop2}
              parentBlocked={hop2Blocked}
              disabled={busy}
              error={errors.hop2}
              onKindsChange={(next) => editKinds('hop2', next)}
              onLiveChange={(next) => editLive('hop2', next)}
            />
            <LayerCard
              hopKey="hop3"
              stepLabel="Hop 3"
              title="L2 → L3 sub-workers"
              description="Deepest allowed delegation hop; Level 3 workers cannot spawn further workers (default: off)."
              hop={draft.hop3}
              parentBlocked={hop3Blocked}
              disabled={busy}
              error={errors.hop3}
              onKindsChange={(next) => editKinds('hop3', next)}
              onLiveChange={(next) => editLive('hop3', next)}
            />
          </div>

          {saveError ? (
            <p role="alert" data-slot="workers-save-error" className="text-xs text-danger">
              {saveError}
            </p>
          ) : null}
        </div>
      </SettingsField>
    </form>
  )
}
