import type { SignalTone } from '@/lib/project-signal'

/** The solid fill and ink of a count, by tone. The inks are tokens (`--signal-ink*`) because the light
 *  theme flips them: dark ink on amber only, white on the darker red, violet and green. */
export const SEGMENT_CLASS: Record<SignalTone, string> = {
  amber: 'bg-pending text-signal-ink-amber',
  red: 'bg-danger text-signal-ink',
  violet: 'bg-status-running text-signal-ink',
  green: 'bg-success text-signal-ink',
}
