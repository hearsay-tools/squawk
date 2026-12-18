import { Count } from './data-primitives'
import type { NavItem } from './nav-items'
import { cn } from '@/lib/utils'

const tones = {
  amber: 'bg-pending/15 text-pending-strong',
  violet: 'bg-status-running/15 text-semantic-violet',
  green: 'bg-success/15 text-semantic-green',
  red: 'bg-danger/15 text-semantic-red',
}

export function NavCount({ badge }: { badge: NavItem['badge'] }) {
  return badge ? <Count value={badge.count} title={badge.description} variant="badge" className={cn('ms-auto shrink-0', tones[badge.tone])} /> : null
}
