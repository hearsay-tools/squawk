import { useMutation, useQueryClient } from '@tanstack/react-query'
import { CircleDashedIcon, GitPullRequestArrowIcon, GitPullRequestCreateIcon, InfoIcon } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'

import { ApiError, createRunPr, deleteRepoBranches } from '@/api/client'
import { queryKeys, useProjectRepoBase, useRepoBranches, useRuns } from '@/api/queries'
import { runAddress } from '@/api/run-address'
import type { RepoBranchEntry } from '@open-mercato/cezar-api-client'
import { CenteredState } from '@/components/centered-state'
import { Sha } from '@/components/data-primitives'
import { PageShellEmptyState, PageShellSparseFooter } from '@/components/page-shell'
import { Button } from '@/components/ui/button'
import { ChangeCounts } from '@/components/diff/change-counts'
import { BranchHistoryNotice, BranchKeptReason, hasIncompleteHistory } from './branch-kept-reason'
import { CheckIcon, CopyIcon, EllipsisIcon, TriangleAlertIcon } from '@/components/design-icons'
import { ReferenceChip } from '@/components/reference-chip'
import { ReferenceStatusProvider, useReferenceStatus } from '@/components/reference-status'
import { referenceStatusPresentation } from '@/lib/reference-status'
import { rawRunStatusPresentation } from '@/lib/status-semantics'
import { StatusDot } from '@/components/status-dot'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { toast } from '@/components/ui/toaster'
import { shortAge } from '@/lib/format'
import { Link } from '@/lib/project-router'
import { MetaLine } from '@/components/meta-line'
import { cn } from '@/lib/utils'

import { GIT_SECTION_PATH } from './git-sections'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'

/** The note the whole Git view shows when the forge could not answer (issue 08 §A). */
export const NO_FORGE_NOTE = 'Squash-merged branches may show as not landed without GitHub'

type Group = { key: 'no-pr' | 'pr-unknown' | 'pr-open' | 'deleted'; title: string; note?: string | undefined; rows: RepoBranchEntry[] }

/** Not landed's groups, in the board's order; an empty group is not drawn. `No pull request`
 *  holds only branches GitHub confirmed have none: when the forge could not answer
 *  (`prStateKnown` false) or did not return a branch's full PR history, the branch goes to
 *  `PR status unknown` (hearsay-tools/squawk#4885). */
export function notLandedGroups(branches: readonly RepoBranchEntry[], prStateKnown: boolean): Group[] {
  const noPr: RepoBranchEntry[] = []
  const prUnknown: RepoBranchEntry[] = []
  const prOpen: RepoBranchEntry[] = []
  const deleted: RepoBranchEntry[] = []
  for (const entry of branches) {
    if (entry.class === 'orphan') deleted.push(entry)
    else if (entry.class !== 'not-landed') continue
    else if (entry.pr && (entry.pr.state === 'open' || entry.pr.state === 'draft')) prOpen.push(entry)
    else if (!prStateKnown || hasIncompleteHistory(entry)) prUnknown.push(entry)
    else noPr.push(entry)
  }
  const groups: Group[] = [
    { key: 'no-pr', title: 'No pull request', note: 'nobody sees this work until you act', rows: noPr },
    // No note: the page-level notice above the list already says why the status is unknown.
    { key: 'pr-unknown', title: 'PR status unknown', rows: prUnknown },
    { key: 'pr-open', title: 'Pull request open', rows: prOpen },
    { key: 'deleted', title: 'Task deleted', note: 'this branch is the only copy of the work', rows: deleted },
  ]
  return groups.filter((group) => group.rows.length > 0)
}

/** Finished tasks this list cannot show yet: their worktree is still on disk, so the branch is
 *  checked out and classed `active` (issue 08 §A), whatever its commits. Counted so the screen
 *  never says "everything landed" over work it is hiding; reclaiming the worktree lists them. */
export function retainedFinishedTasks(branches: readonly RepoBranchEntry[]): number {
  return branches.filter((entry) =>
    entry.class === 'active' && entry.runId !== null && entry.ahead > 0 &&
    (entry.runStatus === 'done' || entry.runStatus === 'failed' || entry.runStatus === 'cancelled'),
  ).length
}

/**
 * Git → Not landed (issue 08 §C): finished tasks whose commits are not on the base, and `cez/*`
 * branches whose task was deleted. Grouped by what the user can do about them: no PR yet, PR status
 * unknown, a PR open, or the branch is all that is left. Nothing here can be bulk-deleted. Delete branch sits in
 * each row's `…` menu and asks for the branch name typed; the server re-classifies it anyway.
 */
export function RepoNotLandedSection() {
  const branches = useRepoBranches()
  const runs = useRuns()
  const scope = queryScope()
  // #922: every PR this view shows is the project's own, and the chips' URL scope guard needs
  // that proof — without the repo base the chips fail closed and never read the status batch.
  const repoBase = useProjectRepoBase()
  const [deleting, setDeleting] = useState<RepoBranchEntry | null>(null)

  if (branches.isPending) {
    return <p data-slot="not-landed-loading" role="status" className="py-5 text-[13px] text-muted-foreground">Loading branches…</p>
  }
  if (branches.isError) {
    return (
      <CenteredState
        icon={<TriangleAlertIcon size={16} />}
        tone="danger"
        heading="h2"
        title="Could not classify the branches"
        subtitle={branches.error.message}
      />
    )
  }
  const groups = notLandedGroups(branches.data.branches, branches.data.prStateKnown)
  // Use the current group even if branch data refreshes while the dialog is open.
  const deletingGroup = deleting && groups.find((group) => group.rows.some((row) => row.name === deleting.name))
  const totalNotLanded = groups.reduce((sum, group) => sum + group.rows.length, 0)
  const retained = retainedFinishedTasks(branches.data.branches)
  const retainedNote = retained > 0 ? (
    <p data-slot="not-landed-retained" className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
      <InfoIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <span>
        {retained} finished task{retained === 1 ? ' still has its' : 's still have their'} worktree and commits not on the base, so {retained === 1 ? 'it is' : 'they are'} not listed here.
        {' '}They show here once the worktree is reclaimed in <Link to={GIT_SECTION_PATH.cleanup} className="underline underline-offset-2 hover:text-foreground">Cleanup</Link>.
      </span>
    </p>
  ) : null
  const finishedAt = new Map((runs.data ?? []).map((run) => [run.id, run.finishedAt]))
  const requests = groups.flatMap((group) => group.rows).flatMap((entry) =>
    entry.pr ? [{ projectId: scope, kind: 'PR' as const, number: entry.pr.number }] : [],
  )

  return (
    <ReferenceStatusProvider projectId={scope} repoBase={repoBase} requests={requests}>
      <div data-slot="repo-not-landed" className="flex flex-col gap-4 pb-[calc(90px+env(safe-area-inset-bottom))] md:pb-0">
        {!branches.data.prStateKnown ? <ForgeNote /> : null}
        <BranchHistoryNotice entries={groups.flatMap((group) => group.rows)} retry={() => void branches.refetch()} />
        {retainedNote}
        {groups.length === 0 ? (
          <PageShellEmptyState
            icon={<GitPullRequestArrowIcon size={16} />}
            title={retained > 0 ? 'Nothing else waiting to land' : 'Everything landed'}
            description={retained > 0
              ? "Every other finished task's commits are on the base branch, or it made none."
              : "Every finished task's commits are on the base branch, or it made none."}
            actions={
              <>
                <Button variant="outline" size="sm" asChild>
                  <Link to={GIT_SECTION_PATH.cleanup}>Check cleanup</Link>
                </Button>
                <Button variant="outline" size="sm" asChild>
                  <Link to="/">View tasks</Link>
                </Button>
              </>
            }
          />
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-5">
            {groups.map((group) => (
              <section key={group.key} data-slot="not-landed-group" data-group={group.key} aria-label={group.title} className="flex flex-col gap-1.5">
                {/* The note wraps under the title on a phone; MetaLine drops the dot that would end the line. */}
                <MetaLine as="h2" className="text-xs text-muted-foreground">
                  <span className="inline-flex items-baseline gap-x-1.5">
                    <span className="font-semibold text-foreground">{group.title}</span>
                    <span className="tabular-nums">{group.rows.length}</span>
                  </span>
                  {group.note}
                </MetaLine>
                <ul className="flex flex-col divide-y divide-border rounded-xl border border-border bg-card">
                  {group.rows.map((entry) => (
                    <NotLandedRow
                      key={entry.name}
                      entry={entry}
                      finishedAt={entry.runId ? finishedAt.get(entry.runId) : undefined}
                      onDelete={() => setDeleting(entry)}
                    />
                  ))}
                </ul>
              </section>
            ))}
            </div>
            {/* A quiet footnote under the list, not a second block: the rows stay the focal point. */}
            <p data-slot="not-landed-note" className="flex items-start gap-1.5 px-1 text-xs leading-snug text-muted-foreground">
              <InfoIcon aria-hidden="true" className="mt-px size-3 shrink-0" />
              Delete a branch from its row's … menu. It confirms and names the commits it drops; nothing here is bulk-deleted.
            </p>
            {totalNotLanded <= 3 ? (
              <PageShellSparseFooter
                summary={`${totalNotLanded} ${totalNotLanded === 1 ? 'branch' : 'branches'} waiting to land. Open a draft PR or inspect worktrees in Cleanup.`}
                actions={
                  <Button variant="outline" size="sm" asChild>
                    <Link to={GIT_SECTION_PATH.cleanup}>Open cleanup</Link>
                  </Button>
                }
              />
            ) : null}
          </div>
        )}
      </div>
      <DeleteBranchDialog entry={deleting} group={deletingGroup?.key ?? 'pr-unknown'} onClose={() => setDeleting(null)} />
    </ReferenceStatusProvider>
  )
}

/** The squash-merge caveat, shown when `prStateKnown` is false. Information, never an error. */
export function ForgeNote({ className }: { className?: string | undefined }) {
  return (
    <p data-slot="git-no-forge" className={cn('flex items-start gap-2 text-xs leading-relaxed text-muted-foreground', className)}>
      <InfoIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      {NO_FORGE_NOTE}.
    </p>
  )
}

function NotLandedRow({ entry, finishedAt, onDelete }: {
  entry: RepoBranchEntry
  finishedAt: string | undefined
  onDelete: () => void
}) {
  return (
    <li data-slot="not-landed-row" data-branch={entry.name} data-branch-class={entry.class} className="flex min-h-[60px] flex-wrap items-start gap-x-3 gap-y-2 px-4 py-3 md:flex-nowrap first:rounded-t-xl last:rounded-b-xl hover:bg-sidebar-row-hover md:items-center">
      <NotLandedTitleAndMeta entry={entry} finishedAt={finishedAt} />
      <NotLandedPr entry={entry} />
      <NotLandedActions entry={entry} onDelete={onDelete} />
    </li>
  )
}

function NotLandedPr({ entry }: { entry: RepoBranchEntry }) {
  return (
    <>
      {entry.pr ? (
        <span data-slot="not-landed-pr" className="hidden shrink-0 items-center gap-1.5 text-xs text-muted-foreground md:flex">
          <ReferenceChip
            plain
            reference={{ kind: 'PR', number: entry.pr.number, url: entry.pr.url }}
            taskTitle={entry.title ?? entry.name}
            status={entry.pr.state === 'draft' ? 'draft' : entry.pr.state === 'closed' ? 'closed' : undefined}
          />
          <PrStateWords entry={entry} />
        </span>
      ) : null}
    </>
  )
}

function NotLandedActions({ entry, onDelete }: { entry: RepoBranchEntry; onDelete: () => void }) {
  const queryClient = useQueryClient()
  const orphan = entry.class === 'orphan'
  const openPr = entry.pr && (entry.pr.state === 'open' || entry.pr.state === 'draft') ? entry.pr : null
  const canCreatePr = !orphan && entry.runId !== null && !openPr

  const draftPr = useMutation({
    mutationFn: () => createRunPr(runAddress(entry.runId!)),
    onSuccess: (result) => {
      toast(`Draft PR created — ${result.url}`)
      void queryClient.invalidateQueries({ queryKey: queryKeys.repoBranches })
      void queryClient.invalidateQueries({ queryKey: queryKeys.runs.all })
    },
    onError: (error: Error) =>
      toast(error instanceof ApiError && error.manual ? `${error.message} — ${error.manual}` : error.message, { tone: 'danger' }),
  })
  const [copied, setCopied] = useState(false)
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (resetTimer.current !== null) clearTimeout(resetTimer.current)
  }, [])
  const copyBranch = () =>
    void navigator.clipboard.writeText(entry.name).then(
      () => {
        toast(`Copied ${entry.name}`)
        // The button says so too, for a moment: a toast alone is easy to miss at the row's edge.
        if (resetTimer.current !== null) clearTimeout(resetTimer.current)
        setCopied(true)
        resetTimer.current = setTimeout(() => setCopied(false), 2000)
      },
      () => toast('Could not copy the branch name', { tone: 'danger' }),
    )

  // On a phone the actions take their own line under the title, indented past the status dot, so
  // Open task and Draft PR stay one tap away (hearsay-tools/squawk#4915); 44px tall there.
  const button = 'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-sm border border-border bg-card px-2.5 text-[12.5px] font-medium text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50 max-md:h-tap max-md:px-3 [&>svg]:size-[12px]'
  return (
    <div data-slot="not-landed-actions" className="flex shrink-0 items-center gap-2 max-md:basis-full max-md:pl-6">
      {entry.runId ? (
        <Link to={`/tasks/${entry.runId}`} data-action="not-landed-open" className={button}>
          Open task
        </Link>
      ) : null}
      {canCreatePr ? (
        <button type="button" data-action="not-landed-create-pr" disabled={draftPr.isPending} onClick={() => draftPr.mutate()} className={button}>
          <GitPullRequestCreateIcon aria-hidden="true" />
          {draftPr.isPending ? 'Creating…' : 'Draft PR'}
        </button>
      ) : null}
      {orphan ? (
        <button type="button" data-action="not-landed-copy" data-copied={copied || undefined} aria-live="polite" onClick={copyBranch} className={button}>
          {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
          {copied ? 'Copied' : 'Copy branch'}
        </button>
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger
          data-action="not-landed-more"
          aria-label={`More actions for ${entry.name}`}
          className="flex size-8 shrink-0 items-center justify-center rounded-sm text-soft-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-md:ml-auto max-md:size-tap"
        >
          <EllipsisIcon aria-hidden="true" className="size-[14px]" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <DropdownMenuItem className={cn(!orphan && 'md:hidden')} onSelect={copyBranch}>Copy branch</DropdownMenuItem>
          <DropdownMenuSeparator className="md:hidden" />
          <DropdownMenuItem data-action="not-landed-delete" variant="destructive" onSelect={onDelete}>Delete branch…</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

function NotLandedTitleAndMeta({ entry, finishedAt }: {
  entry: RepoBranchEntry
  finishedAt: string | undefined
}) {
  const orphan = entry.class === 'orphan'
  const title = orphan ? `No task · last commit “${entry.lastCommit.subject}”` : entry.title ?? entry.name
  // "done 3d" is the task's own finish when the runs list has it, else the last commit's age; the
  // compact age every list uses, with the full local time in its tooltip.
  const at = finishedAt ?? entry.lastCommit.at
  const age = shortAge(at)
  const statusPresentation = entry.runStatus ? rawRunStatusPresentation(entry.runStatus) : undefined
  const when = orphan || !statusPresentation ? age : `${statusPresentation.label}${age ? ` ${age}` : ''}`
  const whenTitle = Number.isFinite(Date.parse(at)) ? new Date(at).toLocaleString() : undefined

  return (
    <>
      {/* On a phone the dot sits on the title's first line: one title-line tall, not centred on the
          whole card. */}
      <span data-slot="not-landed-dot" className="flex h-[1lh] w-[12px] shrink-0 items-center justify-center text-[13px] md:h-[12px]">
        {orphan ? (
          <CircleDashedIcon aria-label="Task deleted" className="size-[12px] text-muted-foreground" />
        ) : (
          <StatusDot tone={statusPresentation?.tone ?? 'neutral'} shape={statusPresentation?.shape ?? 'filled'} aria-label={statusPresentation?.label} />
        )}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {entry.runId ? (
          <Link to={`/tasks/${entry.runId}`} data-slot="not-landed-title" className="min-w-0 rounded-[2px] text-[13px] break-words max-md:line-clamp-2 md:truncate font-medium text-foreground hover:underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring">
            {title}
          </Link>
        ) : (
          <span data-slot="not-landed-title" className="min-w-0 text-[13px] break-words max-md:line-clamp-2 md:truncate font-medium text-foreground" title={title}>{title}</span>
        )}
        {/* Mono for the branch only; counts and ages stay sans. Each separator is its own item, so
            the gap is the same on both sides of every dot. */}
        <span data-slot="not-landed-meta" className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="shrink-0 font-mono text-xs">{entry.name}</span>
          <MetaDot />
          <span className="shrink-0">{entry.ahead} commit{entry.ahead === 1 ? '' : 's'}</span>
          {entry.diffStat ? <><MetaDot /><ChangeCounts adds={entry.diffStat.additions} dels={entry.diffStat.deletions} /></> : null}
          {when ? <><MetaDot /><span className="truncate" title={whenTitle}>{when}</span></> : null}
        </span>
        {entry.parentRunId ? (
          <Link to={`/tasks/${entry.parentRunId}`} data-slot="not-landed-parent" className="w-fit rounded-[2px] text-xs text-muted-foreground hover:underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring">
            Worker of its parent task
          </Link>
        ) : null}
        <NotLandedKeptReason entry={entry} />
      </div>
    </>
  )
}

/** The row's kept reason. An incomplete PR history already sorts the row under `PR status
 *  unknown`, and the notice above the list says why, so a `PR unknown` label would only repeat it. */
function NotLandedKeptReason({ entry }: { entry: RepoBranchEntry }) {
  return hasIncompleteHistory(entry) ? null : <BranchKeptReason entry={entry} />
}

/** A metadata separator: its own flex item, so the row's gap spaces it evenly on both sides. */
function MetaDot() {
  return <span aria-hidden="true" className="shrink-0">·</span>
}

/** `· waiting for review` / `· draft` beside the PR glyph: the forge status when the reference
 *  cache knows it, else the branch payload's own state. */
function PrStateWords({ entry }: { entry: RepoBranchEntry }) {
  const known = referenceStatusPresentation(useReferenceStatus('PR', entry.pr?.number).status)
  const state = entry.pr?.state
  const words = state === 'draft' || state === 'closed' ? state : known ? known.label.toLowerCase() : 'open'
  return <><MetaDot /><span data-slot="not-landed-pr-state">{words}</span></>
}

function deletePrWarning(group: Group['key'], entry: RepoBranchEntry) {
  if (group === 'pr-unknown') return '. Squawk could not confirm whether there is an open pull request.'
  if (group === 'no-pr' && !entry.pr) return ' and no pull request carries it.'
  return '.'
}

/**
 * Delete a not-landed or orphan branch (issue 08 §B3): names the task and what is being dropped,
 * and asks for the branch name typed. The server re-classifies at delete time and needs the same
 * name as `confirm`, so a stale row can never delete more than the user typed.
 */
export function DeleteBranchDialog({ entry, group, onClose }: {
  entry: RepoBranchEntry | null
  group: Group['key']
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  const [typed, setTyped] = useState('')
  const inputId = useId()
  const remove = useMutation({
    mutationFn: (name: string) => deleteRepoBranches({ names: [name], confirm: name }),
    onSuccess: (result) => {
      const dropped = result.dropped?.length ?? 0
      toast(result.deleted.length > 0
        ? `Deleted ${result.deleted[0]}${dropped ? ` and ${dropped} commit${dropped === 1 ? '' : 's'} with it` : ''}`
        : result.refused[0]?.reason ?? 'Nothing was deleted')
      void queryClient.invalidateQueries({ queryKey: queryKeys.repo })
      close()
    },
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
  })
  const close = () => {
    setTyped('')
    onClose()
  }
  const matches = entry !== null && typed.trim() === entry.name
  const commits = entry && `${entry.ahead} commit${entry.ahead === 1 ? '' : 's'}`
  return (
    <AlertDialog open={entry !== null} onOpenChange={(open) => !open && !remove.isPending && close()}>
      <AlertDialogContent data-slot="delete-branch-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {entry?.name}?</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2">
              <p>
                {entry?.class === 'orphan'
                  ? 'Its task was deleted, so this branch is the only copy of the work.'
                  : <>This drops the work of <span className="font-medium text-foreground">{entry?.title ?? entry?.name}</span>. It is not on the base branch{entry && deletePrWarning(group, entry)}</>}
              </p>
              <p data-slot="delete-branch-dropped">
                {commits} will be dropped{entry?.diffStat ? ` (+${entry.diffStat.additions} −${entry.diffStat.deletions})` : ''}, the latest “{entry?.lastCommit.subject}”
                {entry?.lastCommit.sha ? <> (<Sha sha={entry.lastCommit.sha} variant="inline" />)</> : null}.
              </p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault()
            if (matches && entry && !remove.isPending) remove.mutate(entry.name)
          }}
          className="flex flex-col gap-[6px]"
        >
          <label htmlFor={inputId} className="text-[12.5px] text-muted-foreground">
            Type <span className="font-mono text-foreground">{entry?.name}</span> to confirm
          </label>
          <Input
            id={inputId}
            data-slot="delete-branch-confirm"
            autoComplete="off"
            spellCheck={false}
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            className="h-tap font-mono"
          />
        </form>
        <AlertDialogFooter>
          <AlertDialogCancel className="h-tap" disabled={remove.isPending}>Keep it</AlertDialogCancel>
          <AlertDialogAction
            data-action="delete-branch-confirm"
            className="h-tap bg-danger text-danger-foreground hover:brightness-[0.96]"
            disabled={!matches || remove.isPending}
            onClick={(event) => {
              event.preventDefault()
              if (entry) remove.mutate(entry.name)
            }}
          >
            {remove.isPending ? 'Deleting…' : 'Delete branch'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
