import { deriveAttention } from '@/lib/attention'
import { metaStateWord } from '@/lib/run-row-meta'
import { runTitle } from '@/lib/task-groups'
import type { FlightRow } from './flight-model'
import type { DialTask } from './flight-scope'
import { scopeGeometry } from './scope-geometry'

/** A summary alone cannot place a task on the dial. Keep list order for Tab and group hints. */
export function flightLayout(rows: FlightRow[], now: number, size: number) {
  const tasks: DialTask[] = []
  for (const [order, row] of rows.entries()) {
    const { live, key, start, age, state } = row
    if (!live || row.global?.hostId) continue
    const holding = row.group === 'Holding'
    const output = live.outputs?.[0] ?? (!holding && !live.lastOutputAt ? 'Starting' : undefined)
    const attention = deriveAttention(row.run)
    const wait = attention.rung === 'usage-limit' ? metaStateWord(attention, null, row.run, now) : state
    tasks.push({
      key, start, order, holding, title: runTitle(row.run), stage: live.stage,
      wait: holding ? wait : undefined, workers: live.workers.length,
      lastOutputAt: live.lastOutputAt ? Date.parse(live.lastOutputAt) : undefined,
      output: [output, age].filter(Boolean).join(' · '),
    })
  }
  return scopeGeometry(tasks, now, size)
}
