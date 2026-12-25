import type { GroundGroup } from '@/components/ground-menu/ground-groups'
import type { NavItem } from '@/components/nav-items'

/** What the phone shell shows where (`.ai/specs/2026-12-18-four-stations-shell.md` §7). Pure. */

/** Five tabs and Ground fit at 320px with 48px icon boxes. */
const TAB_SLOTS = 5

/** The items with a tab, in the merged order. The cockpit's own pages take slots before links that
 *  open another page. An item that gets no slot is in the Ground sheet. */
export function phoneTabs(items: readonly NavItem[]): NavItem[] {
  const requested = items.filter((item) => item.mobile === 'tab')
  const slots = new Set([...requested.filter((item) => !item.external), ...requested.filter((item) => item.external)].slice(0, TAB_SLOTS))
  return requested.filter((item) => slots.has(item))
}

/** The groups of the Ground menu without the items that have a tab. */
export function groundWithoutTabs(groups: readonly GroundGroup[], tabs: readonly NavItem[]): GroundGroup[] {
  return groups.map((group) => ({
    ...group,
    items: group.items.filter((item) => !tabs.includes(item)),
    current: group.current && !tabs.includes(group.current) ? group.current : null,
  })).filter((group) => group.items.length > 0)
}
