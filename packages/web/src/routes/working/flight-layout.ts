import { deriveAttention } from '@/lib/attention'
import { metaStateWord } from '@/lib/run-row-meta'
import { runTitle } from '@/lib/task-groups'
import type { FlightRow } from './flight-model'
import type { DialTask } from './flight-scope'
import { scopeGeometry } from './scope-geometry'

/** Name the local server only on a dial that also shows other hosts. */
function hostName({ global }: FlightRow, mixed: boolean) {
  return global?.hostLabel ?? global?.hostId ?? (mixed ? 'This server' : undefined)
}

/** Workspace summaries without activity go on the dashed ring. Keep list order for Tab and hints after the
 * tasks that need the user. A task in both lists is one mark. */
export function flightLayout(inFlight: FlightRow[], needsYou: FlightRow[], now: number, size: number) {
  const tasks: DialTask[] = []
  const waiting = new Set(needsYou.map(row => row.key))
  const rows = [...needsYou, ...inFlight.filter(row => !waiting.has(row.key))]
  const mixed = rows.some(row => row.global?.hostId)
  for (const [order, row] of rows.entries()) {
    const { live, key, age, bold, state } = row
    const waits = waiting.has(key)
    if (!live && !row.global) continue
    const holding = row.group === 'Holding'
    const output = holding ? live?.outputs?.[0] : row.line
    const attention = deriveAttention(row.run)
    const wait = attention.rung === 'usage-limit' ? metaStateWord(attention, null, row.run, now + (row.offset ?? 0)) : state
    tasks.push({
      key, order, holding, needsYou: waits, title: runTitle(row.run), code: row.run.squawkCode, stage: live?.stage,
      host: hostName(row, mixed),
      wait: holding ? wait : undefined, workers: live?.workers.length ?? 0,
      silent: bold && !holding && !waits ? age : undefined,
      output: [output, age].filter(Boolean).join(' · '),
    })
  }
  return scopeGeometry(tasks, size)
}
