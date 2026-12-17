import type { CockpitTaskRowLabel } from '@open-mercato/cezar-api-client/contract/cockpit-items'

import { cn } from '@/lib/utils'
import { cockpitIcon } from './nav-items'

export function TaskRowLabelPill({ label, shrinkable = false }: { label: CockpitTaskRowLabel; shrinkable?: boolean | undefined }) {
  const Icon = label.icon !== undefined ? cockpitIcon(label.icon) : null
  return (
    <span
      data-slot="task-row-label"
      data-label-id={label.id}
      title={label.title ?? label.text}
      className={cn(
        'inline-flex max-w-[180px] items-center gap-1 overflow-hidden rounded-full border border-info/30 bg-info/10 px-2 py-px text-xs font-medium text-semantic-info',
        shrinkable ? 'min-w-0 shrink' : 'shrink-0 truncate',
      )}
    >
      {Icon ? <Icon className="size-2.5 shrink-0" aria-hidden="true" /> : null}
      <span className="truncate">{label.text}</span>
    </span>
  )
}

export function TaskRowLabelGroup({ labels }: { labels: readonly CockpitTaskRowLabel[] | undefined }) {
  if (!labels || labels.length === 0) return null
  return (
    <span
      data-slot="task-row-labels"
      className="flex min-w-0 max-w-[55%] shrink items-center gap-1 overflow-hidden"
    >
      {labels.map((label) => (
        <TaskRowLabelPill key={label.id} label={label} shrinkable />
      ))}
    </span>
  )
}
