import { CircleCheckIcon, CircleXIcon, Clock3Icon } from 'lucide-react'
import { GitBranchIcon, GitMergeIcon, GitPullRequestClosedIcon, GitPullRequestDraftIcon, GitPullRequestIcon, SearchIcon } from '@/components/design-icons'
import { useState } from 'react'

import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { useRepoBranches } from '@/api/queries'
import type { BranchClass, RepoBranchEntry, RepoInfo, RepoResponse } from '@open-mercato/cezar-api-client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { toast } from '@/components/ui/toaster'
import { Link } from '@/lib/project-router'
import { BranchHistoryNotice, BranchKeptReason } from './branch-kept-reason'
import { useSwitchBranch, useSwitchPending } from './use-git-checkout'
import { cn, isHttpUrl } from '@/lib/utils'

/**
 * The Git view's All branches section (R5 Step 1.7, issue 06 §3): the branch list `GET /api/repo`
 * already carries, with Switch wired to `POST /api/repo/branch` (1.3) — every predictable git
 * refusal (dirty tree, invalid name) comes back as a 409 whose reason surfaces verbatim as a
 * danger toast. New branch lives in the page header (`NewBranchAction`). The agents' base-branch
 * picker lives in the checkout block, so it is listed once. `GET /repo` leaves the task branches
 * (`cez/*`) out of its switch list; the classified list puts them back here, without a Switch: a
 * task's branch is opened through its task, and is usually checked out in its worktree anyway.
 *
 * Each local branch row carries what `GET /repo/branches` knows of it (issue 08,
 * hearsay-tools/squawk#4378): its class as a small label, its task as a link, its commits ahead
 * of and behind the base, and its PR with the CI status of an open one. The server leaves the PR
 * out when the forge cannot answer, so no forge gate is needed here. A remote-only name has no
 * local head and shows none of these.
 */
export function RepoBranchesSection({ repo, info }: { repo: RepoResponse; info: RepoInfo }) {
  const classified = useRepoBranches()
  const byName = new Map((classified.data?.branches ?? []).map((entry) => [entry.name, entry]))
  const base = classified.data?.base ?? repo.baseBranch ?? info.branch
  const branchAction = useSwitchBranch(queryScope(), (error) => toast(error.message, { tone: 'danger' }))
  const switching = useSwitchPending(queryScope())

  const [branchQuery, setBranchQuery] = useState('')
  const normalizedBranchQuery = branchQuery.trim().toLowerCase()
  const allBranches = allBranchNames(repo, classified.data?.branches)
  const filteredBranches = normalizedBranchQuery
    ? allBranches.filter((name) => name.toLowerCase().includes(normalizedBranchQuery))
    : allBranches

  return (
    <section data-slot="repo-branches" className="flex min-w-0 flex-col gap-4">
      <BranchHistoryNotice entries={classified.data?.branches ?? []} retry={() => void classified.refetch()} />
      <div className="min-w-0 rounded-xl border border-border bg-card p-5">
        <h2 className="sr-only">Branches</h2>
        <label className="relative block">
        <SearchIcon size={16} aria-hidden="true" className="pointer-events-none absolute left-3 top-3 size-4 text-muted-foreground" />
        <Input
          aria-label="Filter branches"
          placeholder="Filter branches…"
          value={branchQuery}
          onChange={(event) => setBranchQuery(event.target.value)}
          className="h-10 rounded-lg border-border bg-card pl-10"
        />
        </label>
        <ul data-slot="repo-branch-list" className="mt-3.5 flex min-w-0 flex-col divide-y divide-border border-t border-border md:max-h-[40rem] md:overflow-y-auto md:overscroll-contain">
          {filteredBranches.map((name) => {
            const current = name === info.branch
            const entry = byName.get(name)
            return (
              <li key={name} data-slot="branch-row" data-branch={name} data-branch-class={entry?.class} className="flex min-h-[60px] flex-col items-start justify-center gap-1.5 py-2 md:flex-row md:items-center md:justify-start md:gap-2.5">
                <span className="flex min-w-0 max-w-full items-center gap-[8px]">
                  {entry?.runId ? (
                    <Link
                      to={`/tasks/${entry.runId}`}
                      data-slot="branch-task-link"
                      title={entry.title ? `Open the task ${entry.title}` : 'Open the task'}
                      className="min-w-0 truncate rounded-[2px] font-mono text-[12px] underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      {name}
                    </Link>
                  ) : (
                    <span className={cn('min-w-0 truncate font-mono text-[12px]', current && 'font-medium')}>{name}</span>
                  )}
                  {/* The checkout is in use by definition: Current already says so. */}
                  {entry && !(current && entry.class === 'active') ? <BranchClassLabel entry={entry} /> : null}
                </span>
                {entry ? <BranchRowFacts entry={entry} base={base} /> : null}
                {entry ? <BranchKeptReason entry={entry} /> : null}
                {name.startsWith('cez/') && !current ? null : current ? (
                  <span
                    data-slot="branch-current"
                    className="flex h-8 shrink-0 items-center rounded-md bg-accent-strong/10 px-2.5 text-[12px] font-medium text-accent-text md:ml-auto"
                  >
                    Current
                  </span>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    data-action="switch-branch"
                    className="md:ml-auto"
                    disabled={switching}
                    onClick={() => branchAction.mutate(name)}
                  >
                    <GitBranchIcon size={16} aria-hidden="true" />
                    Switch
                  </Button>
                )}
              </li>
            )
          })}
          {filteredBranches.length === 0 ? (
            <li data-slot="branch-empty" className="py-3 text-xs text-muted-foreground">
              No branches match “{branchQuery.trim()}”.
            </li>
          ) : null}
        </ul>
      </div>
    </section>
  )
}

/** A local branch's counts against the base, its PR and the PR's CI status. */
function BranchRowFacts({ entry, base }: { entry: RepoBranchEntry; base: string }) {
  const open = entry.pr?.state === 'open' || entry.pr?.state === 'draft'
  return (
    <span data-slot="branch-facts" className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <span
        data-slot="branch-counts"
        title={`${commits(entry.ahead)} ahead of ${base}, ${commits(entry.behind)} behind`}
        className="shrink-0 font-mono tabular-nums"
      >
        <span aria-hidden="true">↑{entry.ahead} ↓{entry.behind}</span>
        <span className="sr-only">{commits(entry.ahead)} ahead of {base}, {commits(entry.behind)} behind</span>
      </span>
      {entry.pr ? <BranchPrChip pr={entry.pr} /> : null}
      {open && entry.pr?.checks ? <ChecksBadge checks={entry.pr.checks} /> : null}
    </span>
  )
}

const commits = (n: number) => `${n} commit${n === 1 ? '' : 's'}`

type BranchPr = NonNullable<RepoBranchEntry['pr']>

const PR_STATE: Record<BranchPr['state'], { icon: typeof GitPullRequestIcon; className: string }> = {
  open: { icon: GitPullRequestIcon, className: 'border-success/40 text-semantic-green' },
  draft: { icon: GitPullRequestDraftIcon, className: 'border-border text-muted-foreground' },
  merged: { icon: GitMergeIcon, className: 'border-merged-strong/35 text-merged-text' },
  closed: { icon: GitPullRequestClosedIcon, className: 'border-danger/40 text-semantic-red' },
}

/** `#<number> <state>`, a link to the PR when its URL is http(s) (#431), else inert. On touch the
 *  link's box is 44px tall around the 24px chip. */
function BranchPrChip({ pr }: { pr: BranchPr }) {
  const { icon: Icon, className } = PR_STATE[pr.state]
  const chip = (
    <span className={cn('inline-flex h-6 items-center gap-1 rounded-[4px] border px-1.5 text-xs font-medium group-hover:bg-muted', className)}>
      <Icon size={12} aria-hidden="true" className="size-3 shrink-0" />
      <span className="font-mono">#{pr.number}</span>
      <span>{pr.state}</span>
    </span>
  )
  const box = 'inline-flex shrink-0 items-center rounded-[4px] max-md:min-h-tap no-hover:min-h-tap'
  return isHttpUrl(pr.url) ? (
    <a
      href={pr.url}
      target="_blank"
      rel="noopener noreferrer"
      data-slot="branch-pr"
      data-pr-state={pr.state}
      title={`Open pull request #${pr.number}`}
      className={cn(box, 'group focus-visible:outline-2 focus-visible:outline-ring')}
    >
      {chip}
    </a>
  ) : (
    <span data-slot="branch-pr" data-pr-state={pr.state} className={box}>{chip}</span>
  )
}

/** The checks badge — the same three words the GitHub tab uses, paired with crisp status icons. */
function ChecksBadge({ checks }: { checks: 'passing' | 'failing' | 'pending' }) {
  const Icon = checks === 'passing' ? CircleCheckIcon : checks === 'failing' ? CircleXIcon : Clock3Icon
  return (
    <span
      data-slot="pr-checks"
      data-checks={checks}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 text-[12px] font-medium',
        checks === 'passing' && 'text-success',
        checks === 'failing' && 'text-danger',
        checks === 'pending' && 'text-muted-foreground',
      )}
    >
      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
      {checks}
    </span>
  )
}

/** The board's words for each class (issue 08 §C). `orphan` is not landed too: its task is gone. */
const CLASS_LABEL: Record<BranchClass, string> = {
  active: 'in use',
  'not-landed': 'not landed',
  orphan: 'not landed',
  merged: 'merged',
  empty: 'empty',
  other: 'yours',
}

function BranchClassLabel({ entry }: { entry: RepoBranchEntry }) {
  return (
    <span
      data-slot="branch-class"
      className={cn(
        'shrink-0 rounded-[4px] border px-1.5 py-px text-xs leading-4 font-medium',
        entry.class === 'active' ? 'border-status-running/40 text-status-running'
          : entry.class === 'not-landed' || entry.class === 'orphan' ? 'border-inbox-count-foreground/40 text-inbox-count-foreground'
          : 'border-border text-soft-foreground',
      )}
    >
      {CLASS_LABEL[entry.class]}
    </span>
  )
}

/** Every branch the view lists: `GET /repo`'s switchable names (local and remote, `cez/*` left
 *  out) plus every classified local branch, which is where the `cez/*` ones come from. Sorted
 *  the way `GET /repo` sorts. Also the All branches count, so the sidebar and the list agree. */
export function allBranchNames(repo: RepoResponse, classified: readonly RepoBranchEntry[] | undefined): string[] {
  const names = new Set<string>(repo.branches)
  for (const entry of classified ?? []) names.add(entry.name)
  return [...names].sort((a, b) => a.localeCompare(b))
}
