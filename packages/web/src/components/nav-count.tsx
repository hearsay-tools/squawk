import { Count } from './data-primitives'

export function NavCount({ badge }: { badge: number | undefined }) {
  return badge ? <Count value={badge} variant="badge" className="ms-auto shrink-0 bg-pending/15 text-pending-strong" /> : null
}
