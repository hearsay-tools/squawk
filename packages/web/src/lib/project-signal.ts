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
 * What a project's mark on the rail says (#618): four counts, in urgency order: `needsYou`
 * (amber), `failedUnread` (red), `inMotion` (violet) and `finishedUnread` (green). The mark's
 * badge (`AttentionBadge`, hearsay-tools/squawk#4882) shows the first with a count as a number and
 * the next as a ringed dot at the mark's corner; the accessible name spells all four.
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

/**
 * The signal in words, for a mark's tooltip and accessible name: `toolkit-dev · 1 needs you ·
 * 1 failed · 2 working · 1 finished`, or `toolkit-dev · idle`. Zero parts are omitted. The mobile
 * drawer reuses this string (slice 4).
 *
 * The counts are complete: the index carries every unarchived run of every project (#864), and
 * archived runs are never live or unread, so no caveat is needed however many runs a project has.
 * `unknown`: the index has not loaded (or never arrived), so nothing is known about this project.
 * That is not "idle" — a quiet claim needs a fetched index behind it.
 */
export function projectSignalLabel(
  name: string,
  signal: ProjectSignal | undefined,
  options: { unknown?: boolean } = {},
): string {
  if (options.unknown) return `${name} · activity unknown`
  const parts = projectSignalParts(signal).map((part) => part.text)
  return [name, parts.length > 0 ? parts.join(' · ') : 'idle'].join(' · ')
}

/** Which of the rail's four segment colours a state word takes. */
export type SignalTone = 'amber' | 'red' | 'violet' | 'green'

/**
 * The non-zero counts as words, in pill order (`1 needs you`, `1 failed`, `2 working`, `1 finished`).
 * `projectSignalLabel` joins them; the mobile drawer paints each in its segment's colour, so both
 * read one list and cannot word a state differently.
 */
export function projectSignalParts(signal: ProjectSignal | undefined): { tone: SignalTone; text: string }[] {
  const { needsYou, failedUnread, inMotion, finishedUnread } = signal ?? IDLE
  const parts: { tone: SignalTone; text: string }[] = []
  if (needsYou > 0) parts.push({ tone: 'amber', text: `${needsYou} needs you` })
  if (failedUnread > 0) parts.push({ tone: 'red', text: `${failedUnread} failed` })
  if (inMotion > 0) parts.push({ tone: 'violet', text: `${inMotion} working` })
  if (finishedUnread > 0) parts.push({ tone: 'green', text: `${finishedUnread} finished` })
  return parts
}

/** Four counts summed across projects, without their times. The mobile menu button shows every project but the current one. */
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
