import type { ComponentPropsWithRef } from 'react'
import type { CockpitTaskTabGroup, CockpitTaskTabTarget } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { CockpitLink } from '@/components/cockpit-link'
import { cockpitIcon } from '@/components/nav-items'
import { ReferenceInline } from '@/components/reference-chip'
import { TabLink } from '@/components/tab-link'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Link } from '@/lib/project-router'
import type { TaskItemTab } from '@/lib/tasks-table'
import { cn } from '@/lib/utils'

/** Reference to one plugin-contributed task tab, keyed by provider group ID and tab ID. */
export type PluginTabRef = { kind: 'tab'; groupId: string; id: string }

/** One plugin-contributed task tab rendered inline in the item-tab fold. */
export type PluginItemTab = PluginTabRef & {
  title: string
  groupLabel?: string | undefined
  icon?: string | undefined
  target: CockpitTaskTabTarget
}

/** A linked item tab in the task header: a linked PR/issue or an inline plugin tab. */
export type ItemTab = TaskItemTab | PluginItemTab

/** Route path for an in-app item tab (`pr`, `issue`, or `artifact` / `page` plugin target). */
export function itemTabPath(runId: string, tab: ItemTab): string {
  if (tab.kind === 'tab') {
    if (tab.target.kind === 'artifact') return `/tasks/${runId}/report/${encodeURIComponent(tab.target.artifactId)}`
    return tab.target.path
  }
  return `/tasks/${runId}/${tab.kind}/${tab.number}`
}

/**
 * Partition server-provided `tabGroups` into:
 * - `inline`: tabs from 1-tab groups or unlabeled groups (participate in `+N` overflow fold);
 * - `grouped`: groups with 2+ tabs and a `label` (rendered as `<label> · N` dropdown menus).
 * Groups with 0 tabs render nothing.
 */
export function partitionTabGroups(tabGroups: readonly CockpitTaskTabGroup[] | undefined): {
  inline: PluginItemTab[]
  grouped: CockpitTaskTabGroup[]
} {
  const inline: PluginItemTab[] = []
  const grouped: CockpitTaskTabGroup[] = []
  for (const group of tabGroups ?? []) {
    if (group.tabs.length === 0) continue
    if (group.tabs.length >= 2 && group.label) {
      grouped.push(group)
      continue
    }
    for (const entry of group.tabs) {
      inline.push({
        kind: 'tab',
        groupId: group.id,
        id: entry.id,
        title: entry.title,
        groupLabel: group.label,
        icon: group.icon,
        target: entry.target,
      })
    }
  }
  return { inline, grouped }
}

/** Shared label content for an item tab (PR/issue reference or plugin tab title). */
export function ItemTabLabel({ tab }: { tab: ItemTab }) {
  if (tab.kind === 'tab') {
    const Icon = cockpitIcon(tab.icon)
    return (
      <>
        <Icon aria-hidden="true" className="mr-1 size-3.5 shrink-0" />
        {tab.groupLabel ? <><span className="sr-only">{tab.groupLabel}</span>{' '}</> : null}
        <span data-slot="plugin-tab-title" className="max-w-40 truncate" title={tab.title}>{tab.title}</span>
      </>
    )
  }
  return (
    <ReferenceInline kind={tab.kind === 'pr' ? 'PR' : 'Issue'} number={tab.number}>
      {/* The space stays OUTSIDE the sr-only span: accname drops it from inside, and the visible
          run trims it at the line start, so it lands in the name alone. */}
      <span><span className="sr-only">{tab.kind === 'pr' ? 'Pull request' : 'Issue'}</span> #{tab.number}</span>
    </ReferenceInline>
  )
}

const ROUTE_TAB_CLASS = '-mb-px flex h-8 items-center rounded-t-md border-b-2 border-transparent px-3 text-[13px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground'

/** One inline item tab in `[data-slot="run-tabs"]`. */
export function InlineItemTab({ runId, item, active, replace }: {
  runId: string
  item: ItemTab
  active: boolean
  replace: boolean
}) {
  if (item.kind === 'tab' && item.target.kind === 'route') {
    return (
      <CockpitLink data-slot="plugin-tab" external to={item.target.path} className={ROUTE_TAB_CLASS}>
        <ItemTabLabel tab={item} />
      </CockpitLink>
    )
  }
  if (item.kind === 'tab' && item.target.kind === 'page') {
    return (
      <CockpitLink
        data-slot="plugin-tab"
        to={item.target.path}
        aria-current={active ? 'page' : undefined}
        className={cn(
          '-mb-px flex h-8 items-center rounded-t-md border-b-2 px-3 text-[13px] font-medium',
          active
            ? 'border-foreground font-semibold text-foreground'
            : 'border-transparent text-muted-foreground hover:bg-muted hover:text-foreground',
        )}
      >
        <ItemTabLabel tab={item} />
      </CockpitLink>
    )
  }
  return (
    <TabLink
      to={itemTabPath(runId, item)}
      active={active}
      replace={replace}
      slot={item.kind === 'tab' ? 'plugin-tab' : undefined}
    >
      <ItemTabLabel tab={item} />
    </TabLink>
  )
}

/** One menu item inside `+N` overflow or a grouped tab dropdown. */
export function PluginTabMenuLink({ runId, target, replace, current, children, ref, ...props }: Omit<ComponentPropsWithRef<'a'>, 'href' | 'target'> & {
  runId: string
  target: CockpitTaskTabTarget
  replace: boolean
  current?: boolean
  children: React.ReactNode
}) {
  const refProp = ref !== undefined ? { ref } : {}
  if (target.kind === 'route') {
    return <CockpitLink {...props} {...refProp} external to={target.path}>{children}</CockpitLink>
  }
  if (target.kind === 'page') {
    return <CockpitLink {...props} {...refProp} to={target.path} aria-current={current ? 'page' : undefined}>{children}</CockpitLink>
  }
  return (
    <Link
      {...props}
      {...refProp}
      to={`/tasks/${runId}/report/${encodeURIComponent(target.artifactId)}`}
      replace={replace}
      aria-current={current ? 'page' : undefined}
    >
      {children}
    </Link>
  )
}

/** A labeled plugin tab group with 2+ tabs rendered as `<label> · N` dropdown menu. */
export function TabGroupMenu({ runId, group, active, replace }: {
  runId: string
  group: CockpitTaskTabGroup
  active: PluginTabRef | null
  replace: boolean
}) {
  const label = group.label!
  const Icon = cockpitIcon(group.icon)
  const open = active && active.groupId === group.id
    ? group.tabs.find((entry) => entry.id === active.id)
    : undefined
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        data-slot={`run-tabs-${group.id}`}
        data-tab-group=""
        aria-label={open ? `${label}, ${group.tabs.length}, showing ${open.title}` : `${label}, ${group.tabs.length}`}
        aria-current={open ? 'page' : undefined}
        className={cn(
          '-mb-px flex h-8 items-center rounded-t-md border-b-2 px-3 text-[13px] font-medium focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-link-foreground max-md:min-h-tap max-md:px-2 max-md:text-[13.5px]',
          open ? 'border-foreground font-semibold text-foreground' : 'border-transparent text-muted-foreground hover:bg-muted hover:text-foreground',
        )}
      >
        <Icon aria-hidden="true" className="mr-1 size-3.5 shrink-0" />
        {label}{' '}
        <span data-slot="tab-count" className="ml-0.5 text-xs font-normal text-soft-foreground">· {group.tabs.length}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-w-[min(28rem,calc(100vw-2rem))]">
        {group.tabs.map((entry) => {
          const current = entry === open
          return (
            <DropdownMenuItem key={`${group.id}:${entry.id}`} asChild className={cn('items-start', current && 'font-semibold')}>
              <PluginTabMenuLink runId={runId} target={entry.target} replace={replace} current={current}>
                <Icon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                <span data-slot="tab-menu-title" className="min-w-0 whitespace-normal">{entry.title}</span>
              </PluginTabMenuLink>
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
