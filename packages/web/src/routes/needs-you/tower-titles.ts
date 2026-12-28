import { createContext, useContext } from 'react'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { isOwnedWorker, runTitle } from '@/lib/task-groups'
import type { Project } from './calm'
import { radarTaskLabel } from './tower-scope'

export const TowerDuplicates = createContext<ReadonlySet<RunSummary>>(new Set())

/** Count tasks, not cards. Check all non-archived roots, including ones outside the queue. */
export function duplicateTitles(projects: readonly Project[]): Set<RunSummary> {
  const duplicates = new Set<RunSummary>()
  for (const project of projects) {
    const first = new Map<string, RunSummary>()
    for (const run of project.runs) {
      if (run.archived || isOwnedWorker(run)) continue
      const key = runTitle(run).trim().replace(/\s+/g, ' ').toLowerCase()
      const previous = first.get(key)
      if (previous) {
        duplicates.add(previous)
        duplicates.add(run)
      } else first.set(key, run)
    }
  }
  return duplicates
}

/** The code is a display qualifier, never part of a saved or editable name. */
export function useTowerTitle() {
  const duplicates = useContext(TowerDuplicates)
  return (run: RunSummary) => duplicates.has(run) ? `@${radarTaskLabel(run)} · ${runTitle(run)}` : runTitle(run)
}
