import { ArrowLeftIcon } from '@/components/design-icons'
import type { UseQueryResult } from '@tanstack/react-query'
import type { RepoCommitPayload } from '@open-mercato/cezar-api-client'

import { Button } from '@/components/ui/button'
import { Link } from '@/lib/project-router'

import { CommitDetail } from './commit-detail'
import type { DiffHandle } from './types'

/**
 * A phone's commit page: the way back to the list, then the same commit pane the desktop draws
 * beside the list, without its card frame.
 */
export function CommitDiffPanel({ commit, sha, backTo, backLabel, slot, loadFileText, diffRef }: {
  commit: UseQueryResult<RepoCommitPayload, Error>
  sha: string
  /** Receives the diff's handle, as on {@link CommitDetail}. */
  diffRef?: { current: DiffHandle | null }
  backTo: string
  backLabel: string
  slot: string
  loadFileText: (path: string) => Promise<string | null>
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mx-4 border-b border-border py-2">
        <Button asChild variant="ghost" size="sm" data-slot="commit-back">
          <Link to={backTo}>
            <ArrowLeftIcon size={16} aria-hidden="true" />
            {backLabel}
          </Link>
        </Button>
      </div>
      <CommitDetail
        commit={commit}
        sha={sha}
        slot={slot}
        loadFileText={loadFileText}
        {...(diffRef ? { diffRef } : {})}
        className="rounded-none border-0 bg-transparent"
      />
    </div>
  )
}
