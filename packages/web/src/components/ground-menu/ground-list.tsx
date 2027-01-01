import { Slot } from 'radix-ui'
import { useId, type ComponentType, type ReactElement, type ReactNode } from 'react'

import { ArrowUpIcon } from '@/components/design-icons'
import { CockpitLink } from '@/components/cockpit-link'
import type { GroundGroup } from '@/components/ground-menu/ground-groups'
import type { NavItem } from '@/components/nav-items'
import { StatusDot } from '@/components/status-dot'
import { ThemeToggle } from '@/components/theme-toggle'
import { VersionChip } from '@/components/version-chip'
import { cn } from '@/lib/utils'

/** What a container puts around each row: a menu item in a menu, nothing in a sheet. `stays` keeps
 *  the container open when the row is chosen. */
export type GroundRowShell = ComponentType<{ className: string; stays?: boolean; children: ReactElement }>

const PlainRow: GroundRowShell = ({ className, children }) => <Slot.Root className={className}>{children}</Slot.Root>

const ROW_CLASS = 'relative flex h-[34px] w-full items-center gap-3 rounded-sm px-2 py-0 text-[13px] text-foreground outline-hidden hover:bg-muted focus-visible:bg-muted touch:h-tap [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-soft-foreground'
const CURRENT_CLASS = 'bg-muted font-semibold before:absolute before:inset-y-1 before:start-0 before:w-0.5 before:rounded-full before:bg-foreground [&_svg]:text-foreground'

export interface GroundListProps {
  /** `groundGroups(…)`. */
  groups: readonly GroundGroup[]
  /** `toolsBlocker(…)`: why a task cannot start, or null. */
  toolsProblem: string | null
  version: string | null
  latestVersion: string | null
  onReview?: () => void
  Row?: GroundRowShell
}

/** The content of the Ground menu: every page that is not a station, the theme and the version. */
export function GroundList({ groups, toolsProblem, version, latestVersion, onReview, Row = PlainRow }: GroundListProps) {
  return (
    <>
      {groups.map(({ scope, label, items, current }) => (
        <Section key={scope} label={label}>
          {items.map((item) => (
            <Row key={`${item.id} ${item.to}`} className={cn(ROW_CLASS, item === current && CURRENT_CLASS)}>
              <GroundLink item={item} workspace={scope === 'workspace'} current={item === current} problem={isTools(item, scope) ? toolsProblem : null} />
            </Row>
          ))}
        </Section>
      ))}
      <Section label="Squawk" aside={version ? <VersionChip version={version} latestVersion={latestVersion} /> : null}>
        {onReview && <Row className={ROW_CLASS}>
          <button type="button" data-action="review-updates" aria-haspopup="dialog" onClick={onReview}><ArrowUpIcon aria-hidden="true" />Review updates</button>
        </Row>}
        <Row stays className={ROW_CLASS}><ThemeToggle showLabel /></Row>
      </Section>
    </>
  )
}

const isTools = (item: NavItem, scope: GroundGroup['scope']) => scope === 'workspace' && item.to === '/tools' && !item.external

function GroundLink({ item: { to, label, icon: Icon, external }, workspace, current, problem, ...row }: { item: NavItem; workspace: boolean; current: boolean; problem: string | null }) {
  return (
    <CockpitLink {...row} to={to} external={external} workspace={workspace} aria-current={current ? 'page' : undefined} aria-label={problem ? `${label}, needs setup` : undefined} title={problem ?? undefined}>
      <span className="relative flex shrink-0">
        <Icon aria-hidden="true" />
        {problem ? <StatusDot tone="pending" data-slot="ground-tools-dot" className="absolute -top-0.5 -right-0.5 ring-[1.5px] ring-popover" /> : null}
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </CockpitLink>
  )
}

function Section({ label, aside, children }: { label: string; aside?: ReactNode; children: ReactNode }) {
  const id = useId()
  return (
    <div role="group" aria-labelledby={id} data-slot="ground-group" className="border-t border-border p-1 first:border-t-0">
      <div className="flex items-center justify-between gap-3 px-2 py-1.5 text-xs font-medium text-soft-foreground">
        <span id={id} className="truncate">{label}</span>
        {aside}
      </div>
      {children}
    </div>
  )
}
