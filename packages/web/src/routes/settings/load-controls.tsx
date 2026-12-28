import type { WorkspaceConfigResponse, WorkspaceResourceStatus } from '@open-mercato/cezar-api-client'
import { DEFAULT_CPU_WATERMARKS, DEFAULT_MEMORY_WATERMARKS } from '@open-mercato/cezar-api-client/contract/resource-limits'
import { useWorkspaceResources } from '@/api/live-resources'
import { Switch } from '@/components/ui/switch'
import { useSavedDraft } from '@/lib/saved-draft'
import { useSavedCue } from './save-cue'
import { SETTINGS_LABEL_CLASS, SettingsField } from './settings-field'
import { useSettingsDraft } from './settings-save-bar'
import type { useWorkspaceConfigSave } from './use-workspace-config-save'

type Props = { resources: WorkspaceConfigResponse['resources']; save: ReturnType<typeof useWorkspaceConfigSave> }

function statusText(status: WorkspaceResourceStatus | undefined) {
  switch (status?.state) {
    case 'disabled': return 'Load checks off'
    case 'unavailable': return 'No fresh readings. Count limits still apply.'
    case 'memory-only': return 'Waiting for memory use to fall'
    case 'normal': return 'Load is within limits'
    case 'held': return status.reason === 'host-cpu' ? 'Waiting for CPU use to fall' : 'Waiting for memory use to fall'
    default: return 'Load status unavailable'
  }
}

function LiveStatus() {
  const status = useWorkspaceResources()
  return (
    <div data-slot="resources-live" className="text-[13px]">
      <p className="font-medium">{statusText(status)}</p>
      {status?.state === 'memory-only' && (
        <p className="text-muted-foreground tabular-nums">Memory {status.memoryPct.toFixed(1)}% · CPU unavailable</p>
      )}
      {status && 'cpuPct' in status && (
        <p className="text-muted-foreground tabular-nums">CPU {status.cpuPct.toFixed(1)}% · Memory {status.memoryPct.toFixed(1)}%</p>
      )}
    </div>
  )
}

// Keep up to 17 significant digits for a round trip, without a binary multiply by 100.
const percentage = new Intl.NumberFormat('en-US', { style: 'percent', maximumSignificantDigits: 17, useGrouping: false })
const percent = (value: number) => percentage.format(value).slice(0, -1)
const parsePercent = (text: string) => /^(?:\d+|\d*\.\d+)$/.test(text) ? Number(`${text}e-2`) : NaN

const samePercent = (a: string, b: string) => parsePercent(a) === parsePercent(b)

function usePair(saved: { high: number; low: number }) {
  const [high, setHigh] = useSavedDraft(percent(saved.high), samePercent)
  const [low, setLow] = useSavedDraft(percent(saved.low), samePercent)
  const pair = { high: parsePercent(high), low: parsePercent(low) }
  return {
    high, low, setHigh, setLow, pair,
    dirty: pair.high !== saved.high || pair.low !== saved.low,
    invalid: !(pair.low >= 0 && pair.low < pair.high && pair.high <= 1),
    discard() { setHigh(percent(saved.high)); setLow(percent(saved.low)) },
  }
}

function Thresholds({ name, draft, disabled }: { name: string; draft: ReturnType<typeof usePair>; disabled: boolean }) {
  return (
    <div className="grid grid-cols-2 gap-3">
      {(['high', 'low'] as const).map(key => (
        <label key={key} className={SETTINGS_LABEL_CLASS}>
          {name} {key === 'high' ? 'stop' : 'resume'} (%)
          <input
            inputMode="decimal"
            data-slot={`resources-${name.toLowerCase()}-${key}`}
            value={draft[key]}
            disabled={disabled}
            aria-invalid={draft.invalid}
            onChange={event => (key === 'high' ? draft.setHigh : draft.setLow)(event.target.value)}
            className="mt-1 block w-full rounded-md border border-input bg-card px-3 py-1.5 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
          />
        </label>
      ))}
    </div>
  )
}

export function LoadControls({ resources, save }: Props) {
  const cue = useSavedCue()
  const cpu = usePair(resources.cpuWatermarks ?? DEFAULT_CPU_WATERMARKS)
  const memory = usePair(resources.memoryWatermarks ?? DEFAULT_MEMORY_WATERMARKS)
  const invalid = cpu.invalid || memory.invalid
  useSettingsDraft({
    dirty: cpu.dirty || memory.dirty,
    invalid,
    busy: save.isPending,
    save: () => save.mutateAsync({
      resources: {
        ...(cpu.dirty && { cpuWatermarks: cpu.pair }),
        ...(memory.dirty && { memoryWatermarks: memory.pair }),
      },
    }),
    discard() { cpu.discard(); memory.discard() },
  })
  return (
    <>
      <SettingsField
        title="Host load limits"
        hint="Hold starts when average CPU (30s) or memory (10s) reaches its stop level. At 95% memory use, the hold is immediate."
        saved={cue.saved}
        toggle={
          <Switch
            aria-label="Host load limits"
            data-slot="resources-load-aware"
            checked={resources.loadAware ?? false}
            disabled={save.isPending}
            onCheckedChange={loadAware => save.mutate({ resources: { loadAware } }, { onSuccess: cue.flash })}
          />
        }
      >
        <LiveStatus />
      </SettingsField>
      <SettingsField title="Load thresholds" hint="Both averages must stay at or below their resume levels for 10 seconds. Then one task starts every 10 seconds across all projects until the queue clears." reportsDirty>
        <div className="grid gap-3">
          <Thresholds name="CPU" draft={cpu} disabled={save.isPending} />
          <Thresholds name="Memory" draft={memory} disabled={save.isPending} />
          {invalid && <p role="alert" className="text-xs text-danger">Use 0–100%. Each resume level must be below its stop level.</p>}
        </div>
      </SettingsField>
    </>
  )
}
