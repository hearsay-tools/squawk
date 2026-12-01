import { FileCodeIcon, GitCommitHorizontalIcon } from '@/components/design-icons'
import { useParams } from 'react-router'
import { useQueries } from '@tanstack/react-query'

import { Link } from '@/lib/project-router'

import { ApiError } from '@/api/client'
import { isHostGatewayOfflineError } from '@/api/host-connection'
import { getRunCommit, getRunCommitFile } from '@/api/client-runs'
import { queryKeys, useRun, useRunCommit, useRunCommits } from '@/api/queries'
import type { ApiRun, ChangedFile, DiffStat, RunCommit } from '@open-mercato/cezar-api-client'
import { CenteredState } from '@/components/centered-state'
import { CodeWorkbench } from '@/components/code-workbench/code-workbench'
import { CommitDetail } from '@/components/diff/commit-detail'
import { fileTextOf } from '@/components/diff/file-text'
import { pageShellDensity, ReadingPage } from '@/components/page-shell'
import { ChangeCounts } from '@/components/diff/change-counts'
import { Sha } from '@/components/data-primitives'
import { CommitDiffPanel } from '@/components/diff/commit-diff-panel'
import { useIsDesktop } from '@/lib/use-desktop'

import { engineOwnsRun } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { RunHeader } from '../task-thread/run-header'
import { CommitList } from './commit-list'
import { gitTabRunFallback } from './git-tab-loading'
import { setSelectedFile, useRevealSelectedFile, useSelectedFile } from './selected-file'

/**
 * `/tasks/:id/commits[/:sha]` — the run's own commits (`<base>..HEAD`) in a code workbench: the
 * list on the left, the selected commit's diff on the right. The URL names the selection, and the
 * newest commit stands in when it names none, so a row click updates the right pane in place.
 * A phone opens a named commit on a single-column page with a back link.
 */
export function TaskCommitsRoute() {
  const { id } = useParams<{ id: string }>()
  const run = useRun(id)

  const fallback = gitTabRunFallback('changes', run)
  if (fallback || !run.data) return fallback
  return <CommitsView run={run.data} />
}

function commitsErrorState(commits: ReturnType<typeof useRunCommits>): { show: boolean; refused: boolean } {
  const show = commits.isError && (!commits.data || !isHostGatewayOfflineError(commits.error))
  const refused = show && commits.error instanceof ApiError && commits.error.status === 409 && !isHostGatewayOfflineError(commits.error)
  return { show, refused }
}

function CommitsView({ run }: { run: ApiRun }) {
  const { sha } = useParams<{ sha: string }>()
  const commits = useRunCommits(run.id, engineOwnsRun(run))
  const desktop = useIsDesktop()
  // Desktop keeps the list beside the commit the URL names, or beside the newest one. A phone
  // opens a named commit on a page of its own, and so does a desktop with no list to keep: a
  // merged task's log (`merge-base..HEAD`) can be empty or refused while its commits still resolve.
  const { show: commitsShowError, refused: commitsRefused } = commitsErrorState(commits)
  const selectedSha = sha ?? commits.data?.commits[0]?.sha
  const ownPage = sha !== undefined && (!desktop || commitsShowError || commits.data?.commits.length === 0)

  return (
    <ReadingPage route="task-commits" density={pageShellDensity(commits.data?.commits.length ?? 0)} flushPadding>
      <RunHeader run={run} tab="commits" />
      {ownPage ? (
        <CommitDiffView runId={run.id} sha={sha} />
      ) : commits.isPending ? (
        <p data-slot="commits-loading" className="px-4 py-6 text-center text-xs text-soft-foreground md:px-9">
          Loading commits…
        </p>
      ) : commitsShowError ? (
        <CenteredState
          icon={<GitCommitHorizontalIcon size={16} />}
          tone={commitsRefused ? 'neutral' : 'danger'}
          heading="h2"
          title={commitsRefused ? 'No commits to show' : 'Could not load the commits'}
          subtitle={commits.error?.message ?? ''}
        />
      ) : !commits.data || commits.data.commits.length === 0 ? (
        <CenteredState
          icon={<GitCommitHorizontalIcon size={16} />}
          tone="neutral"
          heading="h2"
          title="No commits yet"
          subtitle="This task hasn't committed anything on its branch. Autosave commits and any the agent makes appear here."
        />
      ) : (
        <CommitsWorkspace run={run} commits={commits.data.commits} selectedSha={selectedSha} />
      )}
    </ReadingPage>
  )
}

function CommitsWorkspace({
  run,
  commits,
  selectedSha,
}: {
  run: ApiRun
  commits: RunCommit[]
  selectedSha: string | undefined
}) {
  const activeCommit = useRunCommit(run.id, selectedSha)
  const commitStats = useCommitStats(run.id, commits)
  // Each commit opens at the task's selected file when it touches that file.
  const diffRef = useRevealSelectedFile(run.id, `commit:${selectedSha ?? ''}`, activeCommit.data?.files)
  const selectedPath = useSelectedFile(run.id)

  return (
    <CodeWorkbench
      className="px-4 py-5 md:px-9"
      treeSlot="task-commits-pane"
      tree={
        <>
          <CommitList
            slot="task-commits"
            selectedSha={selectedSha}
            heading={
              <h2 className="text-sm font-semibold text-foreground">
                {commits.length} {commits.length === 1 ? 'commit' : 'commits'} in this task
              </h2>
            }
            className="w-full"
            commits={commits.map((commit: RunCommit) => ({
              ...commit,
              href: `/tasks/${run.id}/commits/${commit.sha}`,
              stat: commitStats.get(commit.sha),
            }))}
          />
          {selectedSha && activeCommit.data && activeCommit.data.files.length > 0 ? (
            <CommitFiles
              runId={run.id}
              sha={selectedSha}
              files={activeCommit.data.files}
              selected={selectedPath}
              onPick={(path) => {
                setSelectedFile(run.id, path)
                diffRef.reveal(path)
              }}
            />
          ) : null}
        </>
      }
    >
      {selectedSha ? (
        <CommitDetail
          commit={activeCommit}
          sha={selectedSha}
          slot="task-commit-preview"
          heading="h3"
          diffRef={diffRef}
          loadFileText={(path) => fileTextOf(() => getRunCommitFile(run.id, selectedSha, path))}
        />
      ) : null}
    </CodeWorkbench>
  )
}

function CommitDiffView({ runId, sha }: { runId: string; sha: string }) {
  const commit = useRunCommit(runId, sha)
  const diffRef = useRevealSelectedFile(runId, `commit:${sha}`, commit.data?.files)

  return (
    <CommitDiffPanel
      commit={commit}
      sha={sha}
      diffRef={diffRef}
      backTo={`/tasks/${runId}/commits`}
      backLabel="All commits"
      slot="task-commit"
      loadFileText={(path) => fileTextOf(() => getRunCommitFile(runId, sha, path))}
    />
  )
}

/** Up to this many commits, every list row fetches its commit to show its ± stat. A longer
 *  list shows the numbers only for commits already in the query cache (opened this session). */
const COMMIT_STAT_FETCH_MAX = 12

/** Each commit's ± stat for its list row, through the same query the commit view reads. */
function useCommitStats(runId: string, commits: RunCommit[]): Map<string, DiffStat> {
  const fetchAll = commits.length <= COMMIT_STAT_FETCH_MAX
  const results = useQueries({
    queries: commits.map((commit) => ({
      queryKey: queryKeys.runs.commit(runId, commit.sha),
      queryFn: ({ signal }: { signal: AbortSignal }) => getRunCommit(runId, commit.sha, { signal }),
      enabled: fetchAll,
      retry: false,
    })),
  })
  const stats = new Map<string, DiffStat>()
  results.forEach((result, index) => {
    const sha = commits[index]?.sha
    if (sha && result.data?.stat) stats.set(sha, result.data.stat)
  })
  return stats
}

/** The selected commit's own files with their ± counts. A row selects that file for the task and
 *  scrolls the diff beside it there; the heading's link leads to the whole task's Changes view. */
function CommitFiles({ runId, sha, files, selected, onPick }: {
  runId: string
  sha: string
  files: ChangedFile[]
  selected: string | null
  onPick: (path: string) => void
}) {
  return (
    <section data-slot="task-commit-files" className="mt-4 rounded-xl border border-border bg-card p-4">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 className="text-sm font-semibold text-foreground">
          {files.length} {files.length === 1 ? 'file' : 'files'} in{' '}
          <Sha sha={sha} variant="inline" className="text-[13px] font-medium" />
        </h2>
        <Link to={`/tasks/${runId}/changes`} className="text-xs text-muted-foreground hover:text-foreground">
          All task changes ›
        </Link>
      </div>
      <ul className="space-y-1">
        {files.map((file) => (
          <li key={file.path}>
            <button
              type="button"
              data-slot="task-commit-file"
              title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
              aria-current={file.path === selected ? 'true' : undefined}
              onClick={() => onPick(file.path)}
              className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground aria-[current=true]:bg-muted aria-[current=true]:text-foreground"
            >
              <FileCodeIcon size={16} aria-hidden="true" className="size-[15px] shrink-0" />
              <span className="min-w-0 flex-1 break-all">{file.path}</span>
              <ChangeCounts adds={file.adds} dels={file.dels} className="font-mono text-xs" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
