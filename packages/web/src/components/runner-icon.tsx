import type { RunnerEntry } from '@open-mercato/cezar-api-client/contract/runners'
import { runnerEntry, useRunners } from '@/api/runners'
import type { TaskRowModel } from '@/lib/task-model'
import { cn } from '@/lib/utils'

/** A runner supplies geometry, never markup. The surrounding label owns its accessible name. */
export function RunnerIcon({ logo, className }: { logo: RunnerEntry['logo']; className?: string }) {
  if (!logo) return null
  return (
    <svg data-slot="runner-icon" aria-hidden="true" viewBox={logo.viewBox.join(' ')} fill="currentColor"
      className={cn('inline-block size-[1.2em] shrink-0 align-[-0.23em] me-[0.45em]', className)}>
      <path fillRule="evenodd" d={logo.path} />
    </svg>
  )
}

/** Stay inline: a fact can wrap, a table cell can truncate and a worker can append effort. */
export function RunnerModelLabel({ runner, logo, model }: {
  runner: string | undefined
  logo?: RunnerEntry['logo']
  model: string | undefined
}) {
  if (!runner || !model) return runner || model || null
  const text = `${runner} · ${model}`
  if (!logo) return text
  return (
    <span title={text}>
      <RunnerIcon logo={logo} />
      <span className="sr-only">{runner} · </span>{model}
    </span>
  )
}

/** Remote rows share the host's query, never a same-id mark from the local registry. */
export function RegisteredRunnerModel({ id, model, hostId }: { id: string; model: string | undefined; hostId?: string }) {
  const entry = runnerEntry(useRunners(hostId).data, id)
  const runner = entry?.displayName ?? id
  if (hostId && !model) return <span title={runner}>{runner}</span>
  return <RunnerModelLabel runner={runner} logo={entry?.logo} model={model} />
}

export function TaskRunnerModel({ row }: { row: TaskRowModel }) {
  const { runner, model, removedRunner } = row.run
  if (row.hostId && runner && !removedRunner) {
    return <RegisteredRunnerModel hostId={row.hostId} id={runner} model={model?.trim()} />
  }
  if (!row.runnerEntry?.logo) return row.runnerModel
  return <RunnerModelLabel runner={row.runnerEntry.displayName} logo={row.runnerEntry.logo} model={model?.trim()} />
}
