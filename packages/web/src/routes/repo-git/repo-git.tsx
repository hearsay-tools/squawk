import './repo-git.css'
import { GitBranchIcon, TriangleAlertIcon } from '@/components/design-icons'

import { useParams } from 'react-router'

import { useRepo, useRepoBranches, useRepoCommit } from '@/api/queries'
import type { RepoBranchEntry, RepoInfo, RepoResponse } from '@open-mercato/cezar-api-client'
import { CenteredState } from '@/components/centered-state'
import { Button } from '@/components/ui/button'
import { SHA_DISPLAY_LENGTH } from '@/components/data-primitives'
import { PageShell, pageShellDensity, type PageShellTemplate } from '@/components/page-shell'
import { useIsDesktop } from '@/lib/use-desktop'

import { GitRefreshButton, GitSectionPicker } from './git-screen'
import { gitSectionLabel } from './git-section-list'
import { fetchedAgo, type GitSection } from './git-sections'
import { NewBranchAction } from './new-branch-dialog'
import { RepoBackLink } from './repo-back-link'
import { allBranchNames, RepoBranchesSection } from './repo-branches'
import { RepoChangesSection } from './repo-changes'
import { RepoCommitsSection } from './repo-commits'
import { CleanupBranchesCard } from './repo-cleanup-branches'
import { RepoGitLoading } from './repo-git-loading'
import { RepoNotLandedSection } from './repo-not-landed'
import { WorktreesPanel } from './worktrees-panel'

/**
 * `/git…` — the Git view (issue 06 §3, #622): is the base my agents start from right, and what
 * came back into it? The sections are the page's first column (`SectionPage`); a narrow page draws
 * the checkout block and a pill strip of them above the open section (hearsay-tools/squawk#5169),
 * so `/git` opens on its commits. The main area shows the open section under a header with a title and a
 * meta line:
 *
 * - Recently on main (`/git`, and `/git/commits[/:sha]`): the log grouped by day, with the
 *   selected commit beside it on desktop; a phone opens a commit on its own page, titled by it.
 * - Not landed (`/git/not-landed`, issue 08): finished tasks whose commits are not on the base.
 * - Cleanup (`/git/cleanup`): the worktrees on disk (moved here from Settings) and the branches
 *   safe to delete.
 * - All branches (`/git/branches`): the branch list with Switch, and New branch in the header.
 * - Uncommitted changes (`/git/changes`): the main tree's diff, reached from the checkout block.
 *
 * Every section is a URL, so each deep-links and survives a refresh.
 */
function gitSectionTemplate(section: GitSection): PageShellTemplate {
  return section === 'main' || section === 'changes' ? 'Split' : 'Table'
}

export function RepoGitRoute({ section }: { section: GitSection }) {
  const repo = useRepo()
  const { sha } = useParams<{ sha: string }>()
  // A phone has no Refresh beside this error (the header carrying it never renders), so the
  // error state offers the retry itself.
  const isDesktop = useIsDesktop()
  const template = gitSectionTemplate(section)
  // The bare `/git` is the phone's Git home: a Back to Git there would point at itself.
  const back = section !== 'main' || sha !== undefined ? <RepoBackLink /> : undefined

  if (repo.isPending) return <RepoGitLoading />
  if (repo.isError) {
    return (
      <PageShell template={template} route="repo-git" density="empty" beforeHeader={back}>
        <CenteredState
          icon={<TriangleAlertIcon size={16} />}
          tone="danger"
          title="Could not load the repository"
          subtitle={repo.error.message}
          actions={isDesktop ? undefined : (
            <Button variant="outline" data-action="repo-retry" disabled={repo.isFetching} onClick={() => void repo.refetch()}>
              Try again
            </Button>
          )}
        />
      </PageShell>
    )
  }
  const info = repo.data.info
  if (!info) {
    return (
      <PageShell template={template} route="repo-git" density="empty" beforeHeader={back}>
        <CenteredState
          icon={<GitBranchIcon size={16} />}
          tone="neutral"
          title="Not a git repository"
          subtitle={`Squawk is running outside a git repository — start it inside one to browse changes, commits and branches.`}
        />
      </PageShell>
    )
  }
  return <RepoView repo={repo.data} info={info} section={section} />
}

function RepoView({ repo, info, section }: { repo: RepoResponse; info: RepoInfo; section: GitSection }) {
  const template = gitSectionTemplate(section)
  // The full classification costs a diff per unlanded branch: only the two sections that list
  // branches read it. The pills count from `/repo/branches/counts`.
  const branches = useRepoBranches(section === 'branches' || section === 'not-landed')
  const commitPage = useCommitPage(section)
  const isDesktop = useIsDesktop()
  // On a narrow page the list sections open under the checkout block and the section pills; the
  // uncommitted files and a phone's commit page are pages of their own, with Back to Git.
  const pickerSection = section !== 'changes' && !commitPage ? section : null
  const density = section === 'not-landed' && branches.isPending ? 'full' : pageShellDensity(gitSectionCount(repo, section, branches.data?.branches))

  return (
    <PageShell
      template={template}
      route="repo-git"
      density={density}
      rootProps={{ 'data-git-section': section }}
      beforeHeader={pickerSection ? <GitSectionPicker repo={repo} info={info} section={pickerSection} /> : <RepoBackLink />}
      header={{
        title: commitPage?.title ?? gitSectionLabel(section, info.branch),
        headerSlot: 'repo-header',
        subtitle: commitPage ? <>Commit {commitPage.shortSha} on {info.branch}</> : <SectionMeta repo={repo} info={info} section={section} />,
        subtitleSlot: 'repo-meta',
        ...(pickerSection && !isDesktop ? { secondaryActions: <GitRefreshButton /> } : {}),
        ...(section === 'branches' ? { primaryAction: <NewBranchAction from={info.branch} /> } : {}),
      }}
    >
      <GitSectionBody repo={repo} info={info} section={section} />
    </PageShell>
  )
}

/** How many rows the open section holds, for the shell's density. */
function gitSectionCount(repo: RepoResponse, section: GitSection, branches: readonly RepoBranchEntry[] | undefined): number {
  switch (section) {
    case 'main': return repo.log.length
    case 'changes': return repo.status.length
    case 'branches': return allBranchNames(repo, branches).length
    case 'not-landed': return branches?.filter((b) => b.class === 'not-landed' || b.class === 'orphan').length ?? 0
    case 'cleanup': return 4
  }
}

function GitSectionBody({ repo, info, section }: { repo: RepoResponse; info: RepoInfo; section: GitSection }) {
  switch (section) {
    case 'main': return <RepoCommitsSection repo={repo} info={info} />
    case 'not-landed': return <RepoNotLandedSection />
    case 'cleanup':
      return (
        <div data-slot="repo-cleanup" className="flex flex-col gap-4 pb-[calc(90px+env(safe-area-inset-bottom))] md:pb-0">
          <WorktreesPanel />
          <CleanupBranchesCard base={repo.baseBranch ?? info.branch} />
        </div>
      )
    case 'branches': return <RepoBranchesSection repo={repo} info={info} />
    case 'changes': return <RepoChangesSection />
  }
}

/** A phone's commit page is titled by its commit (the subject, or the short sha until it loads).
 *  Desktop keeps the section title: the list it names stays on screen beside the commit. */
function useCommitPage(section: GitSection): { title: string; shortSha: string } | undefined {
  const { sha } = useParams<{ sha: string }>()
  const desktop = useIsDesktop()
  const page = section === 'main' && !desktop ? sha : undefined
  const commit = useRepoCommit(page)
  if (!page) return undefined
  const shortSha = page.slice(0, SHA_DISPLAY_LENGTH)
  return { title: commit.data?.subject ?? `Commit ${shortSha}`, shortSha }
}

/** The header's meta line: one fact about the open section, in the soft ink the board uses. */
function SectionMeta({ repo, info, section }: { repo: RepoResponse; info: RepoInfo; section: GitSection }) {
  const base = repo.baseBranch ?? info.branch
  switch (section) {
    case 'main': {
      const count = repo.log.length === 0 ? 'No commits yet' : `Latest ${repo.log.length} commit${repo.log.length === 1 ? '' : 's'} in the main checkout`
      return <>{count}{repo.tracking ? ` · ${fetchedAgo(repo.tracking)}` : ''}</>
    }
    case 'not-landed':
      return <>Finished tasks whose commits are not on {base}</>
    case 'branches':
      return <BranchesMeta repo={repo} info={info} />
    case 'changes':
      return <>{repo.status.length} uncommitted file{repo.status.length === 1 ? '' : 's'} in the main checkout</>
    case 'cleanup':
      // The section's invariant, stated where it applies; the server enforces it (issue 08 §C).
      return <>Nothing here can delete work that is not on {base}</>
  }
}

function BranchesMeta({ repo, info }: { repo: RepoResponse; info: RepoInfo }) {
  const count = allBranchNames(repo, useRepoBranches().data?.branches).length
  return <>{count} branch{count === 1 ? '' : 'es'} · on {info.branch}</>
}
