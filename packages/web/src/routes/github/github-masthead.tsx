import type { GithubData } from '@open-mercato/cezar-api-client'
import { CenteredState } from '@/components/centered-state'
import { CockpitLink } from '@/components/cockpit-link'
import { RelativeTime } from '@/components/data-primitives'
import { CircleDotIcon, GitPullRequestIcon, RefreshCwIcon } from '@/components/design-icons'
import { PageShellActionButton, stationPageHeading, type PageShellHeaderProps } from '@/components/page-shell'
import { usePageActions } from '@/lib/capabilities'
import { cn } from '@/lib/utils'
import type { StationPageContextValue } from '@/components/shell-contexts'
import type { GithubView } from './github'
import { ACTIVE_FILTER_LABEL, type GithubFilter } from './github-sidebar-model'

type GithubPageActionsProps = {
  refreshing: boolean
  onRefresh: () => void
  /** The phone header: Refresh alone, as an icon beside the title. */
  compact?: boolean
}

/** Build the PageShell header props for GitHub so its masthead uses the shared shell slots
 *  and unified header button size while preserving historic `data-slot` hooks. */
export function githubHeaderProps(context: StationPageContextValue, { view: _view, activeFilter, isDesktop, gh, actions }: {
  view: GithubView
  activeFilter: GithubFilter
  isDesktop: boolean
  gh: GithubData
  actions: GithubPageActionsProps
}): PageShellHeaderProps {
  const syncedAt = gh.sync?.syncedAt ?? gh.syncedAt
  return stationPageHeading(context, {
    station: 'github',
    intakeFilter: ACTIVE_FILTER_LABEL[activeFilter],
    subtitle: gh.repo ? (
      <span className="block min-w-0 truncate">
        {gh.sync?.status === 'refreshing' && 'Updating… · '}
        <span data-slot="gh-repo">{gh.repo}</span>
        <span data-slot="gh-synced" title={syncedAt ? new Date(syncedAt).toLocaleString() : undefined}>
          {' '}· {syncedAt ? <RelativeTime iso={syncedAt} prefix="Synced " /> : 'Not synced yet'}
        </span>
      </span>
    ) : undefined,
    secondaryActions: <GithubPageActions {...actions} compact={!isDesktop} />,
  })
}

function PageActionLinks({ page }: { page: string }) {
  const actions = usePageActions(page)
  return (
    <>
      {actions.map((action) => (
        <PageShellActionButton key={action.id} variant="outline" asChild>
          <CockpitLink to={action.target.path} external={action.target.kind === 'route'}>
            {action.label}
          </CockpitLink>
        </PageShellActionButton>
      ))}
    </>
  )
}

/** Registered page actions and Refresh: page-level actions on the shared header row. */
export function GithubPageActions({ refreshing, onRefresh, compact = false }: GithubPageActionsProps) {
  if (compact) {
    return (
      <PageShellActionButton
        type="button"
        variant="ghost"
        data-slot="gh-refresh"
        aria-label="Refresh from GitHub"
        title="Refresh from GitHub"
        disabled={refreshing}
        onClick={onRefresh}
      >
        <RefreshCwIcon size={17} aria-hidden="true" className={cn('size-[17px]', refreshing && 'motion-safe:animate-spin')} />
      </PageShellActionButton>
    )
  }
  return (
    <div data-slot="gh-page-actions" className="flex shrink-0 flex-wrap items-center gap-2">
      <PageActionLinks page="/github" />
      <PageShellActionButton
        type="button"
        variant="outline"
        data-slot="gh-refresh"
        title="Refresh from GitHub"
        disabled={refreshing}
        onClick={onRefresh}
      >
        <RefreshCwIcon size={16} aria-hidden="true" className={cn('size-3.5', refreshing && 'motion-safe:animate-spin')} />
        Refresh
      </PageShellActionButton>
    </div>
  )
}

/** No item to show: an empty list, or a number the tab cannot find. */
export function GithubNothingSelected({ view, number }: { view: GithubView; number: number | null }) {
  return (
    <CenteredState
      icon={view === 'issues' ? <CircleDotIcon size={16} /> : <GitPullRequestIcon size={16} />}
      tone="neutral"
      heading="h2"
      title={number === null ? 'Nothing selected' : 'Not found'}
      subtitle={
        number === null
          ? `No open ${view === 'issues' ? 'issues' : 'pull requests'} to show.`
          : // Since #730 a closed or merged item IS reachable — type its number into the
            // search box and the tab asks GitHub directly — so the honest advice is to
            // search, not the old "it may be closed" shrug.
            `#${number} is not among the open ${view === 'issues' ? 'issues' : 'pull requests'}. Go back to the list and search for ${number} to look it up on GitHub, closed and merged included.`
      }
    />
  )
}
