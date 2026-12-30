import { GithubSync } from '@/components/github-sync'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ExternalLinkIcon, LinkIcon, SearchXIcon } from 'lucide-react'
import { CircleDotIcon, GitPullRequestIcon, TriangleAlertIcon } from '@/components/design-icons'
import { useParams } from 'react-router'
import type { ReactNode } from 'react'

import { Link } from '@/lib/project-router'

import { getGithubItem } from '@/api/client'
import { queryKeys, useGithubChecks, useGithubItem, useHealth, useProjects, useRun, useTaskRepoBase } from '@/api/queries'
import type { ApiRun, GithubItem } from '@open-mercato/cezar-api-client'
import { CenteredState } from '@/components/centered-state'
import { GithubItemDetail } from '@/components/github-item-detail'
import { ReadingPage } from '@/components/page-shell'
import { Button } from '@/components/ui/button'
import { isFinishedOrArchived } from '@/lib/task-groups'
import type { RepoBase } from '@/lib/github-repo-base'
import { mayBeRenamedItem, taskItemTabs, taskReferences } from '@/lib/tasks-table'
import { isHttpUrl } from '@/lib/utils'

import { GitTabLoadError } from '../task-git/git-tab-loading'
import { ItemStartAction, TaskReadNotice } from '../github/item-start-action'
import { useGithubTasks, useItemTask } from '../github/use-github-row-tasks'
import { TaskGithubItemLoading } from './task-github-loading'
import './task-github-item.css'

const KIND_LABEL = { issue: 'Issue', pr: 'Pull request' } as const

/**
 * `/tasks/:id/issue/:n` and `/tasks/:id/pr/:n` (spec #692) — one of the task's linked issues or
 * PRs, read in place under the run header (its tab active), then the same detail the GitHub
 * view shows, minus its list chrome (no back link, no Conversation/Changes sub-nav).
 *
 * Only a number the task is linked to is fetched. `taskItemTabs` is the same list the header's
 * tabs come from, so a hand-typed `/pr/99` cannot turn the task page into a viewer for any PR of
 * the repository — and cannot ask GitHub about it either.
 */
export function TaskGithubItemRoute({ kind }: { kind: 'issue' | 'pr' }) {
  const { id } = useParams<{ id: string }>()
  const run = useRun(id)

  if (run.isPending) return <TaskGithubItemLoading kind={kind} />
  if (run.isError) return <GitTabLoadError tab="github-item" error={run.error} />
  return <ItemView run={run.data} kind={kind} />
}

function ItemView({ run, kind }: { run: ApiRun; kind: 'issue' | 'pr' }) {
  const { n } = useParams<{ n: string }>()
  const number = Number(n)
  const { repoBase, lookup } = useTaskRepoBase(run)
  // `repoBase` decides which URL references count as own. Until the registry and health have
  // answered it is unknown, and judging "not linked" then would flash a refusal for a real tab.
  // Both hooks run on every render: an `||` would skip the second while the first is pending.
  const projects = useProjects()
  const health = useHealth()
  const settling = projects.isPending || health.isPending
  const linked = taskItemTabs(run, repoBase).some((tab) => tab.kind === kind && tab.number === number)
  // Until GitHub gives the current name, this number may be ours under a new address.
  const undecided = !lookup.data && mayBeRenamedItem(run, { kind, number }, repoBase)
  const item = useGithubItem(kind, number, linked)

  return (
    <ReadingPage route="task-github-item" density={linked ? 'full' : 'empty'} flushPadding>
      {linked ? (
        <ItemBody run={run} kind={kind} number={number} repoBase={repoBase} item={item} />
      ) : undecided && lookup.isError ? (
        <ItemUnavailable
          run={run}
          kind={kind}
          number={number}
          repoBase={repoBase}
          reason={lookup.error.message}
          retryError={null}
          retryButton={<Button variant="outline" onClick={() => void lookup.refetch()}>Retry</Button>}
        />
      ) : settling || undecided ? (
        <TaskGithubItemLoading kind={kind} number={number} heading="h2" />
      ) : (
        <CenteredState
          icon={<LinkIcon size={16} />}
          tone="neutral"
          heading="h2"
          title={`#${n} is not linked to this task`}
          subtitle="Only the issues and pull requests this task references open here."
          actions={
            <Button asChild variant="outline">
              <Link to={`/tasks/${run.id}`}>Back to the session</Link>
            </Button>
          }
        />
      )}
    </ReadingPage>
  )
}

function itemHasPr(kind: 'issue' | 'pr', item: ReturnType<typeof useGithubItem>): boolean {
  return kind === 'pr' && item.data?.available === true && item.data.item !== null
}

function itemChecksFor(
  kind: 'issue' | 'pr',
  number: number,
  checksMap: Record<number, GithubItem['checks']> | undefined,
  itemChecks: GithubItem['checks'],
): GithubItem['checks'] {
  return kind === 'pr' ? checksMap?.[number] ?? itemChecks : itemChecks
}

function ItemRetryButton({
  retry,
  kind,
  number,
}: {
  retry: { isPending: boolean; mutate: (key: ReturnType<typeof queryKeys.githubItem>) => void }
  kind: 'issue' | 'pr'
  number: number
}) {
  return (
    <Button variant="outline" disabled={retry.isPending} onClick={() => retry.mutate(queryKeys.githubItem(kind, number))}>
      Retry
    </Button>
  )
}

function ItemLoadError({
  kind,
  number,
  error,
  retryButton,
}: {
  kind: 'issue' | 'pr'
  number: number
  error: Error
  retryButton: ReactNode
}) {
  return (
    <CenteredState
      icon={<TriangleAlertIcon size={16} />}
      tone="danger"
      heading="h2"
      title={`Could not load ${KIND_LABEL[kind].toLowerCase()} #${number}`}
      subtitle={error.message}
      actions={retryButton}
    />
  )
}

function ItemUnavailable({
  run,
  kind,
  number,
  repoBase,
  reason,
  retryError,
  retryButton,
}: {
  run: ApiRun
  kind: 'issue' | 'pr'
  number: number
  repoBase: RepoBase | undefined
  reason: string
  retryError: Error | null
  retryButton: ReactNode
}) {
  const KindIcon = kind === 'pr' ? GitPullRequestIcon : CircleDotIcon
  const url = taskReferences(run, repoBase).find((reference) => {
    return (reference.kind === 'PR') === (kind === 'pr') && reference.number === number
  })?.url
  return (
    <CenteredState
      icon={<KindIcon size={16} />}
      tone="neutral"
      heading="h2"
      title="GitHub is unavailable"
      // A retry that itself failed in transport says so; one gh answered replaces `data`.
      subtitle={retryError?.message ?? reason}
      actions={
        <>
          {retryButton}
          {url && isHttpUrl(url) ? (
            <Button asChild variant="outline">
              <a href={url} target="_blank" rel="noopener noreferrer">
                open on GitHub
                <ExternalLinkIcon aria-hidden="true" />
              </a>
            </Button>
          ) : null}
        </>
      }
    />
  )
}

function ItemNotFound({ label, repoBase }: { label: string; repoBase: RepoBase | undefined }) {
  return (
    <CenteredState
      icon={<SearchXIcon />}
      tone="neutral"
      heading="h2"
      title={`${label} was not found in ${repoPath(repoBase) ?? 'this repository'}`}
      subtitle="It may have been deleted, or the number points at a different repository."
    />
  )
}

function ItemLoaded({
  run,
  repo,
  item,
  labelColors,
  checks,
}: {
  run: ApiRun
  repo: RepoBase | undefined
  item: GithubItem
  labelColors: Record<string, string> | undefined
  checks: GithubItem['checks']
}) {
  // This page is the page of its own task, so only another one counts.
  const tasks = useGithubTasks(repo, run.id)
  const task = useItemTask(item, tasks)
  return (
    <div className={item.kind === 'pr' ? 'contents' : 'min-w-0 px-0.5 md:px-2'}>
      <TaskReadNotice tasks={tasks} />
      <GithubItemDetail
        item={item}
        colors={labelColors ?? {}}
        checks={checks}
        backLink={null}
        subNav={null}
        headerAction={<ItemStartAction item={item} task={task} quiet={!isFinishedOrArchived(run)} />}
      />
    </div>
  )
}

function ItemBody({
  run,
  kind,
  number,
  repoBase,
  item,
}: {
  run: ApiRun
  kind: 'issue' | 'pr'
  number: number
  repoBase: RepoBase | undefined
  item: ReturnType<typeof useGithubItem>
}) {
  const queryClient = useQueryClient()
  // Retry asks gh again rather than the server's cache — the cached answer is what just failed.
  // The key is taken when Retry is PRESSED: `queryKeys` reads the live project scope, and a reader
  // who switched projects before the answer landed must not get this project's item filed under
  // theirs (review g3 #1).
  const retry = useMutation({
    mutationFn: (_key: ReturnType<typeof queryKeys.githubItem>) => getGithubItem(kind, number, { refresh: true }),
    onSuccess: (data, key) => queryClient.setQueryData(key, data),
  })
  // The checks badge: the item route answers `checks: null`, so the rollup comes from the lazy
  // checks route for this one PR, exactly as the GitHub view hydrates its selection (#664).
  // Unavailable or unknown falls back to the item's own value, as it does there. The tab glyphs
  // keep reading the header's ref-status batch; this asks about the open PR alone.
  const hasPr = itemHasPr(kind, item)
  const checksQuery = useGithubChecks(hasPr ? [number] : [], hasPr)
  const checksMap = checksQuery.data?.available ? checksQuery.data.checks : undefined
  const label = `${KIND_LABEL[kind]} #${number}`
  // One Retry for both failures: a request that never landed, and gh answering `available: false`
  // (auth, transport, no remote) — a 200 the client would otherwise keep for its whole staleTime.
  const retryButton = <ItemRetryButton retry={retry} kind={kind} number={number} />

  if (item.isPending) return <TaskGithubItemLoading kind={kind} number={number} heading="h2" />
  if (item.isError) {
    return <ItemLoadError kind={kind} number={number} error={retry.error ?? item.error} retryButton={retryButton} />
  }
  const data = item.data
  if (!data.available) {
    return (
      <ItemUnavailable
        run={run}
        kind={kind}
        number={number}
        repoBase={repoBase}
        reason={data.reason}
        retryError={retry.error}
        retryButton={retryButton}
      />
    )
  }
  if (!data.item) {
    return <ItemNotFound label={label} repoBase={repoBase} />
  }
  return (
    <div className={hasPr ? 'task-pr min-w-0 px-0.5 md:px-2' : 'contents'}>
      <div className="task-item-sync">
        <GithubSync sync={data.sync} retry={() => retry.mutate(queryKeys.githubItem(kind, number))} pending={retry.isPending} />
        {hasPr && checksQuery.data?.sync?.status !== 'fresh' && (
          <GithubSync
            label="Checks"
            sync={checksQuery.data?.sync}
            pending={checksQuery.isFetching}
            retry={() => void queryClient.invalidateQueries({ queryKey: queryKeys.githubChecks([number]) })}
          />
        )}
      </div>
      <ItemLoaded
        run={run}
        repo={repoBase}
        item={data.item}
        labelColors={data.labelColors}
        checks={itemChecksFor(kind, number, checksMap, data.item.checks)}
      />
    </div>
  )
}

/** `owner/repo` of the project's repository, as GitHub names it now. */
function repoPath(repoBase: RepoBase | undefined): string | undefined {
  if (!repoBase) return undefined
  try {
    return new URL(typeof repoBase === 'object' ? repoBase[0] : repoBase).pathname.split('/').filter(Boolean).slice(0, 2).join('/') || undefined
  } catch {
    return undefined
  }
}
