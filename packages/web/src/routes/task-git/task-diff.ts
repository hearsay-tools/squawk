import { useMemo } from 'react'
import type { ApiRun, ChangedFile, DiffStat } from '@open-mercato/cezar-api-client'
import { engineOwnsRun } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { ApiError } from '@/api/client'
import { runResultVersion, useRunChanges, useRunResult } from '@/api/queries'
import { isWorktreeRemovedResult } from '@/components/stored-diff-banner'
import { diffStatFromChanges, splitUnifiedDiff } from '@/lib/unified-diff'

export interface StoredDiffState {
  failed: boolean
  pending: boolean
  available: boolean
  observedAt: string | undefined
  headSha: string | undefined
  truncated: boolean
  worktreeRemoved: boolean
  workspaceDeleted: boolean
  files: ChangedFile[]
  stat: DiffStat | undefined
}

export function useStoredDiffFallback(run: ApiRun, enabled: boolean): StoredDiffState {
  const version = runResultVersion(run)
  const result = useRunResult(run.id, { includeDiff: true, enabled, version })
  const data = enabled ? result.data : undefined
  const patch = data?.diff.state === 'available' ? data.diff.patch : undefined
  const available = patch !== undefined
  const files = useMemo(() => (patch ? splitUnifiedDiff(patch) : []), [patch])
  const stat = useMemo(() => (available && files.length > 0 ? diffStatFromChanges(files) : undefined), [available, files])
  return {
    failed: enabled && result.isError,
    pending: enabled && result.isPending,
    available,
    observedAt: data?.observedAt,
    headSha: data?.head.sha,
    truncated: data?.diff.state === 'available' ? data.diff.truncated || Boolean(data.diff.patchTruncated) : false,
    worktreeRemoved: data ? isWorktreeRemovedResult(data) : false,
    workspaceDeleted: data?.workspace.state === 'deleted',
    files,
    stat,
  }
}

/** A 409 from /changes is an answer, not an outage: "no worktree — …" (or a git failure). */
function isChangesRefused(changes: ReturnType<typeof useRunChanges>): boolean {
  return changes.isError && changes.error instanceof ApiError && changes.error.status === 409
}

/** The review card and Changes must agree even after the worktree was removed. */
export function useTaskDiff(run: ApiRun, enabled = true) {
  const changes = useRunChanges(enabled ? run.id : undefined, engineOwnsRun(run))
  const changesRefused = enabled && isChangesRefused(changes)
  const stored = useStoredDiffFallback(run, changesRefused)
  const files = stored.available ? stored.files : changes.data?.files
  return { changes, changesRefused, stored, files }
}
