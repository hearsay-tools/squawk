import { useQuery } from '@tanstack/react-query'
import type { RunSummary } from '@open-mercato/cezar-api-client'

import { getRuns } from './client'
import { projectAddress } from './run-address'

/**
 * One project's run list by EXPLICIT id — the sidebar's per-group task lists (step 3.3), which
 * must read projects the mounted scope cannot reach. Keyed `[projectId, 'runs', 'list']`: for
 * the ACTIVE project that is the very entry `useRuns()` fills and the stream patches, so the
 * two views share one cache; for any other project it is that project's own entry, kept fresh
 * by refetch-on-expand rather than by the stream (the stream filter applies only the active
 * scope's events). `enabled: false` parks the fetch — a COLLAPSED group costs one registry
 * row, never a runs request (spec, "40 registered projects" row) — while still reading any
 * cached answer, which is what lets a collapsed group keep its attention badge.
 */
export function useProjectRuns<T = RunSummary[]>(projectId: string, enabled = true, select?: (runs: RunSummary[]) => T) {
  return useQuery<RunSummary[], Error, T>({
    queryKey: [projectId, 'runs', 'list'] as const,
    queryFn: ({ signal }) => getRuns(projectAddress({ projectId }), { signal }),
    enabled,
    ...(select ? { select } : {}),
  })
}

