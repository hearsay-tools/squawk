import type { RunIndexEntry } from '@open-mercato/cezar-api-client'
import {
  changeProjectSignal,
  emptyProjectSignal,
  isZeroProjectSignal,
  projectSignal,
  projectSignalsEqual,
  runSignalCategory,
  type ProjectSignal,
  type SignalCategory,
} from '@open-mercato/cezar-api-client/contract/project-signal'

/**
 * What Squawk says about a project's tasks: four counts, in urgency order: `needsYou` (amber),
 * `failedUnread` (red), `inMotion` (violet) and `finishedUnread` (green).
 *
 * Core classification (`runSignalCategory`, `projectSignal`, `projectSignalsEqual`) lives in
 * `@open-mercato/cezar-contract/project-signal` so the server and cockpit share one rule.
 */
export { changeProjectSignal, isZeroProjectSignal, projectSignal, projectSignalsEqual, runSignalCategory }
export type { ProjectSignal, SignalCategory }

const IDLE: ProjectSignal = emptyProjectSignal()

/** Every project's signal from the workspace runs index. A project with no runs has no entry. */
export function signalsByProject(runs: readonly RunIndexEntry[]): Map<string, ProjectSignal> {
  const byProject = new Map<string, RunIndexEntry[]>()
  for (const run of runs) {
    const rows = byProject.get(run.projectId)
    if (rows) rows.push(run)
    else byProject.set(run.projectId, [run])
  }
  return new Map([...byProject].map(([projectId, rows]) => [projectId, projectSignal(rows)]))
}

/** The colour of a count: needs you, failed, working, finished. */
export type SignalTone = 'amber' | 'red' | 'violet' | 'green'

/** Four counts summed across projects, without their times. The elsewhere chip shows every project but the current one. */
export function sumSignals(signals: readonly (ProjectSignal | undefined)[]): ProjectSignal {
  const total = { ...IDLE }
  for (const signal of signals) {
    if (!signal) continue
    total.needsYou += signal.needsYou
    total.failedUnread += signal.failedUnread
    total.inMotion += signal.inMotion
    total.finishedUnread += signal.finishedUnread
  }
  return total
}

/**
 * The two lower-case letters on a mark: the first letters of the first two words of the name
 * (split on `-`, `_`, space or `.`), or the first two letters of a one-word name.
 */
export function projectInitials(name: string): string {
  const words = name.split(/[-_ .]+/).filter((word) => word !== '')
  const letters = words.length >= 2 ? [words[0]!, words[1]!].map((word) => [...word][0]!) : [...(words[0] ?? '')].slice(0, 2)
  return letters.join('').toLowerCase()
}
