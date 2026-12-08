import { ArrowDownToLineIcon, LoaderCircleIcon } from 'lucide-react'
import { ArrowDownIcon, BotIcon, GitCommitHorizontalIcon } from '@/components/design-icons'
import { useMemo, useRef } from 'react'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { useParams } from 'react-router'

import { Link } from '@/lib/project-router'

import { getRepoCommitFile } from '@/api/client'
import { useRepoCommit } from '@/api/queries'
import type { LogEntry, RepoInfo, RepoResponse, RepoTracking } from '@open-mercato/cezar-api-client'
import { CenteredState } from '@/components/centered-state'
import { ReferenceChip } from '@/components/reference-chip'
import { CodeWorkbench } from '@/components/code-workbench/code-workbench'
import { CommitDetail } from '@/components/diff/commit-detail'
import { fileTextOf } from '@/components/diff/file-text'
import { CommitDiffPanel } from '@/components/diff/commit-diff-panel'

import { useIsDesktop } from '@/lib/use-desktop'
import { cn } from '@/lib/utils'

import { ShaChip } from '../task-git/commit-list'

import { PullConfirmDialog } from './git-checkout-block'
import { checkoutTracking, GIT_PHONE_MAIN_PATH, gitAge, gitAgeTitle, groupCommitsByDay } from './git-sections'
import { useGitCheckout } from './use-git-checkout'

/**
 * Recently on main (issue 06 §3, issue 08 §C): the recent-commit log `GET /api/repo` carries,
 * grouped by the commit's own day (`at`), each 52px row (subject, then `sha · author · age`)
 * deep-linking to `/git/commits/:sha`. A row names where the commit came from when the server
 * knows (`source`: the PR and the task, linking to the task).
 * When the base is behind its upstream, an Incoming bar offers the pull first.
 *
 * On desktop the log is a code workbench (hearsay-tools/squawk#4378): the list on the left and the
 * selected commit on the right, the URL's commit or else the newest. A phone shows the list alone,
 * and a commit opens on a page of its own.
 */
export function RepoCommitsSection({ repo, info }: { repo: RepoResponse; info: RepoInfo }) {
  const { sha } = useParams<{ sha: string }>()
  const desktop = useIsDesktop()
  const log = repo.log
  const days = useMemo(() => groupCommitsByDay(log), [log])
  // A commit link with no list to keep beside it (a phone, or an empty log) is a page of its own.
  if (sha && (!desktop || log.length === 0)) return <CommitDiffView sha={sha} />

  const tracking = checkoutTracking(repo, info)
  const incoming = tracking && tracking.behind > 0 ? <IncomingBar info={info} tracking={tracking} /> : null
  if (log.length === 0) {
    return (
      <>
        {incoming ? <div>{incoming}</div> : null}
        <CenteredState
          icon={<GitCommitHorizontalIcon size={16} />}
          tone="neutral"
          heading="h2"
          title="No commits yet"
          subtitle="The log is empty — this repository has no commits to show."
        />
      </>
    )
  }
  const list = (
    <div data-slot="repo-commits" className="flex flex-col gap-4">
      {incoming}
      {days.map((day) => (
        <section key={day.label} data-slot="repo-commit-day" aria-label={day.label} className="flex flex-col gap-1.5">
          <h2 className="text-xs font-medium text-muted-foreground">{day.label}</h2>
          <ul className="flex flex-col divide-y divide-border rounded-xl border border-border bg-card">
            {day.commits.map((commit) => (
              <CommitRow key={commit.hash} commit={commit} selected={desktop && sameCommit(commit.hash, sha ?? log[0]?.hash)} stacked={desktop} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
  if (!desktop) return list
  const selectedSha = sha ?? (log[0]?.hash as string)
  return (
    <CodeWorkbench className="flex-none" treeSlot="repo-commits-pane" tree={list}>
      <RepoCommitDetail sha={selectedSha} />
    </CodeWorkbench>
  )
}

/** A log row's full hash against the URL's sha, which may be abbreviated (a short sha someone
 *  copied, or a link from before the log sent full hashes): a prefix names the same commit. */
function sameCommit(hash: string, sha: string | undefined): boolean {
  return sha !== undefined && sha.length > 0 && hash.toLowerCase().startsWith(sha.toLowerCase())
}

/** One log row. Beside a commit pane (`stacked`), the source moves under the meta line: the
 *  narrow list has no room for it beside the subject. */
function CommitRow({ commit, selected, stacked }: { commit: LogEntry; selected: boolean; stacked: boolean }) {
  return (
    <li
      data-selected={selected ? 'true' : undefined}
      className={cn(
        'flex min-h-[52px] gap-3.5 first:rounded-t-xl last:rounded-b-xl hover:bg-sidebar-row-hover',
        stacked ? 'flex-col items-stretch gap-0' : 'items-center',
        selected && 'bg-muted/70',
      )}
    >
      <Link
        to={`/git/commits/${commit.hash}`}
        data-slot="commit-row"
        data-sha={commit.hash}
        aria-current={selected ? 'true' : undefined}
        className="flex min-h-[52px] min-w-0 flex-1 flex-col justify-center gap-0.5 px-4 py-2 focus-visible:outline-2 focus-visible:outline-ring"
      >
        <span data-slot="commit-row-subject" title={commit.subject} className="line-clamp-2 break-words text-[13px] font-medium text-foreground">{commit.subject}</span>
        <span data-slot="commit-row-meta" className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <ShaChip sha={commit.hash} />
          <span aria-hidden="true" className="shrink-0">·</span>
          <span className="truncate">{commit.author} · <span title={gitAgeTitle(commit.when, commit.at)}>{gitAge(commit.when, commit.at)}</span></span>
        </span>
      </Link>
      <CommitSource source={commit.source} stacked={stacked} />
    </li>
  )
}

/** `⑂ PR #698 🤖 Picker pill prefixes`, linking to the task when known. An absent
 *  `source` only means `attributeLog`'s best-effort match found no run (a cherry-pick, a merge
 *  subject it does not recognise), never that a person wrote the commit, so it claims nothing about
 *  authorship. Hidden below `md`, where the row has no room beside its subject. */
function CommitSource({ source, stacked }: { source: LogEntry['source']; stacked: boolean }) {
  const cell = cn(
    'hidden shrink-0 items-center gap-[5px] text-xs text-muted-foreground md:flex',
    stacked ? '-mt-1.5 max-w-full self-start px-4 pb-2.5' : 'max-w-[45%] pr-4',
  )
  if (!source) return null
  return (
    <Link
      to={`/tasks/${source.runId}`}
      data-slot="commit-source"
      data-source="task"
      aria-label={`From the task ${source.title}${source.prNumber !== null ? `, pull request #${source.prNumber}` : ''}`}
      className={cn(cell, 'rounded-[4px] hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring')}
    >
      {source.prNumber !== null ? (
        <ReferenceChip reference={{ kind: 'PR', number: source.prNumber }} taskTitle={source.title} status="merged" plain inert className="shrink-0" />
      ) : null}
      <BotIcon aria-hidden="true" className="size-[12px] shrink-0" />
      <span className="min-w-0 truncate">{source.title}</span>
    </Link>
  )
}

/** "2 commits on origin/main are not in your checkout yet" + Pull (issue 08 §C), as of the last
 *  fetch. Pulls the checked-out branch through the same hook and confirmation as the checkout block,
 *  so it only renders while the base IS the checked-out branch (`checkoutTracking`). */
function IncomingBar({ info, tracking }: { info: RepoInfo; tracking: RepoTracking }) {
  const checkout = useGitCheckout(queryScope(), info)
  const pullRef = useRef<HTMLButtonElement>(null)
  return (
    <div data-slot="git-incoming" className="flex min-h-[44px] items-center gap-2.5 rounded-xl border border-border bg-card px-4 py-2">
      <ArrowDownToLineIcon aria-hidden="true" className="size-[14px] shrink-0 text-inbox-count-foreground" />
      <span className="min-w-0 flex-1 text-[12.5px] text-muted-foreground">
        {tracking.behind} commit{tracking.behind === 1 ? '' : 's'} on {tracking.ref} {tracking.behind === 1 ? 'is' : 'are'} not in your checkout yet
      </span>
      <button
        ref={pullRef}
        type="button"
        data-action="repo-pull-incoming"
        disabled={!checkout.hasRemote || checkout.pulling}
        onClick={() => void checkout.pull()}
        className="inline-flex h-[28px] shrink-0 items-center gap-[4px] rounded-[6px] bg-muted px-[10px] text-[12px] font-medium text-foreground hover:brightness-110 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50 max-md:h-tap [&>svg]:size-[12px]"
      >
        {checkout.pulling ? <LoaderCircleIcon aria-hidden="true" className="motion-safe:animate-spin" /> : <ArrowDownIcon aria-hidden="true" />}
        Pull
      </button>
      <PullConfirmDialog checkout={checkout} returnFocus={pullRef} />
    </div>
  )
}

function RepoCommitDetail({ sha }: { sha: string }) {
  return <CommitDetail commit={useRepoCommit(sha)} sha={sha} slot="repo-commit-preview" loadFileText={(path) => fileTextOf(() => getRepoCommitFile(sha, path))} />
}

/** A phone's single-column commit page, with its way back to the list. */
function CommitDiffView({ sha }: { sha: string }) {
  return (
    <CommitDiffPanel
      commit={useRepoCommit(sha)}
      sha={sha}
      backTo={GIT_PHONE_MAIN_PATH}
      backLabel="All recent commits"
      slot="repo-commit"
      loadFileText={(path) => fileTextOf(() => getRepoCommitFile(sha, path))}
    />
  )
}
