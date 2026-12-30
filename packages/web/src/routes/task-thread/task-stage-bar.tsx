import type { TaskStage } from '@open-mercato/cezar-api-client/contract/run-status'
import { TASK_STAGES } from '@/lib/task-stages'
import { cn } from '@/lib/utils'

/** The stage and time of one task, over its fact rows. `pending` keeps the place of a stage that still loads. */
export function TaskStageBar({ stage, time, pending = false }: { stage: TaskStage | undefined; time: string; pending?: boolean }) {
  const current = TASK_STAGES.findIndex(item => item.stage === stage)
  return (
    <div tabIndex={-1} data-slot="task-stage" className="min-w-0 pb-4 text-xs text-muted-foreground">
      <div className="flex min-h-4 items-baseline justify-between gap-2 font-mono">
        {stage ? <span className="font-semibold tracking-wide uppercase">{TASK_STAGES[current]?.label}</span> : null}
        <span className="text-end text-balance">{time}</span>
      </div>
      {stage || pending ? <ol aria-label="Task stages" aria-hidden={pending} className={cn('mt-2.5 grid grid-cols-4 gap-1', pending && 'invisible')}>
        {TASK_STAGES.map(({ stage: value, label }, index) => (
          <li key={value} aria-current={value === stage ? 'step' : undefined} className={cn('border-t-[3px] pt-1 font-semibold', index < current ? 'border-success' : index === current ? 'border-status-running text-foreground' : 'border-border')}>
            {label}{value === stage ? <span className="sr-only"> (current stage)</span> : null}
          </li>
        ))}
      </ol> : null}
    </div>
  )
}
