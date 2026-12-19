import { useId } from 'react'
import {
  Badge,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  cn,
} from '@hearsay-tools/squawk/cockpit-kit'
import {
  MAX_LIVE_WORKERS,
  WORKSPACE_KIND_OPTIONS,
  hopAllowsSpawning,
  type HopDraft,
  type HopKey,
  type WorkspaceKindsChoice,
} from './workers-draft'

export interface LayerCardProps {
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

export function LayerCard({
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
