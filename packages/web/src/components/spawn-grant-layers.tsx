import { useId } from 'react'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { cn } from '@/lib/utils'
import {
  MAX_LIVE_WORKERS,
  WORKSPACE_KIND_OPTIONS,
  hopAllowsSpawning,
  updateHopKinds,
  updateHopLive,
  type HopDraft,
  type HopKey,
  type SpawnGrantDraft,
  type WorkspaceKindsChoice,
} from './spawn-grant-draft'

interface LayerCardProps {
  hopKey: HopKey
  stepLabel: string
  title: string
  description: string
  hop: HopDraft
  parentBlocked: boolean
  disabled: boolean
  error?: string | undefined
  onKindsChange: (next: WorkspaceKindsChoice) => void
  onLiveChange: (next: string) => void
}

function statusMeta(hop: HopDraft, parentBlocked: boolean): { label: string; variant: 'secondary' | 'outline' } {
  if (parentBlocked) return { label: 'Blocked by parent', variant: 'outline' }
  if (hopAllowsSpawning(hop)) return { label: 'Active', variant: 'secondary' }
  return { label: 'Off', variant: 'outline' }
}

function LayerCard({
  hopKey,
  stepLabel,
  title,
  description,
  hop,
  parentBlocked,
  disabled,
  error,
  onKindsChange,
  onLiveChange,
}: LayerCardProps) {
  const kindsId = useId()
  const liveId = useId()
  const errorId = `${liveId}-error`
  const locked = disabled || parentBlocked
  const liveDisabled = locked || hop.kinds === 'none'
  const status = statusMeta(hop, parentBlocked)

  return (
    <div
      data-slot={`workers-layer-${hopKey}`}
      data-blocked={parentBlocked ? 'true' : undefined}
      className={cn(
        'flex flex-col gap-3 rounded-lg border border-border bg-background p-4',
        parentBlocked && 'opacity-70',
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Badge variant="outline">{stepLabel}</Badge>
          <h3 className="text-sm font-medium text-foreground">{title}</h3>
        </div>
        <Badge variant={status.variant} data-slot={`workers-layer-${hopKey}-status`}>
          {status.label}
        </Badge>
      </div>

      <p className="text-xs leading-relaxed text-muted-foreground">
        {parentBlocked ? 'Enable the parent hop above before configuring this layer.' : description}
      </p>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
        <div className="flex min-w-0 flex-col gap-1.5">
          <Label htmlFor={kindsId} className="text-xs font-medium text-foreground">
            Workspace kinds
          </Label>
          <Select
            value={hop.kinds}
            disabled={locked}
            onValueChange={(value) => onKindsChange(value as WorkspaceKindsChoice)}
          >
            <SelectTrigger
              id={kindsId}
              aria-label={`${title} workspace kinds`}
              data-slot={`workers-${hopKey}-kinds`}
              className="settings-select w-full"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {WORKSPACE_KIND_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex min-w-0 flex-col gap-1.5">
          <Label htmlFor={liveId} className="text-xs font-medium text-foreground">
            Max concurrent
          </Label>
          <Input
            id={liveId}
            type="number"
            inputMode="numeric"
            min={0}
            max={MAX_LIVE_WORKERS}
            step={1}
            aria-label={`${title} max concurrent`}
            aria-invalid={error !== undefined}
            aria-describedby={error ? errorId : undefined}
            data-slot={`workers-${hopKey}-live`}
            value={hop.kinds === 'none' ? '0' : hop.live}
            disabled={liveDisabled}
            onChange={(event) => onLiveChange(event.target.value)}
            className="tabular-nums"
          />
        </div>
      </div>

      {error ? (
        <p id={errorId} role="alert" data-slot={`workers-${hopKey}-error`} className="text-xs text-danger">
          {error}
        </p>
      ) : null}
    </div>
  )
}

export interface SpawnGrantLayersProps {
  draft: SpawnGrantDraft
  errors: Partial<Record<HopKey, string>>
  disabled?: boolean
  onChange: (next: SpawnGrantDraft) => void
}

/** Three-hop (4-layer) delegation editor shared by Settings → Workers and the Workflow builder. */
export function SpawnGrantLayers({
  draft,
  errors,
  disabled = false,
  onChange,
}: SpawnGrantLayersProps) {
  const hop2Blocked = !hopAllowsSpawning(draft.hop1)
  const hop3Blocked = hop2Blocked || !hopAllowsSpawning(draft.hop2)

  return (
    <div className="flex flex-col gap-3">
      <LayerCard
        hopKey="hop1"
        stepLabel="Hop 1"
        title="Root → L1 workers"
        description="Direct workers a root task can start (default: isolated worktree & shared workspace, up to 32 live)."
        hop={draft.hop1}
        parentBlocked={false}
        disabled={disabled}
        error={errors.hop1}
        onKindsChange={(next) => onChange(updateHopKinds(draft, 'hop1', next))}
        onLiveChange={(next) => onChange(updateHopLive(draft, 'hop1', next))}
      />
      <LayerCard
        hopKey="hop2"
        stepLabel="Hop 2"
        title="L1 → L2 sub-workers"
        description="Sub-workers each Level 1 worker can start (default: shared workspace only, 1 live at a time)."
        hop={draft.hop2}
        parentBlocked={hop2Blocked}
        disabled={disabled}
        error={errors.hop2}
        onKindsChange={(next) => onChange(updateHopKinds(draft, 'hop2', next))}
        onLiveChange={(next) => onChange(updateHopLive(draft, 'hop2', next))}
      />
      <LayerCard
        hopKey="hop3"
        stepLabel="Hop 3"
        title="L2 → L3 sub-workers"
        description="Deepest allowed delegation hop; Level 3 workers cannot spawn further workers (default: off)."
        hop={draft.hop3}
        parentBlocked={hop3Blocked}
        disabled={disabled}
        error={errors.hop3}
        onKindsChange={(next) => onChange(updateHopKinds(draft, 'hop3', next))}
        onLiveChange={(next) => onChange(updateHopLive(draft, 'hop3', next))}
      />
    </div>
  )
}
