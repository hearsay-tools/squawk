import type { ProjectSignal, SignalCategory, SignalTone } from '@/lib/project-signal'
import { cn } from '@/lib/utils'

/**
 * The attention badge, shared by every surface that shows a project's signal: the desktop rail
 * (#618) and the mobile menu button and drawer rows (#620), and the phone's Needs you tab. One form
 * and one colour set, so a mark reads the same wherever it appears; only placement and the ring
 * colour change, through the class props.
 *
 * One numeric counter for the most urgent state that has a count, at the mark's top-right, and
 * one dot in the tone of the next state, at its bottom-right (hearsay-tools/squawk#4882). Two
 * stacked multi-segment pills crowded a 36px mark and the menu icon; the full four counts stay
 * in the mark's accessible name and, where a row has room, in its state words.
 */

/** Fill and ink per tone. The inks are tokens (`--signal-ink*`) because the light theme flips
 *  them: dark ink on amber only, white on the darker red, violet and green. */
export const SEGMENT_CLASS: Record<SignalTone, string> = {
  amber: 'bg-pending text-signal-ink-amber',
  red: 'bg-danger text-signal-ink',
  violet: 'bg-status-running text-signal-ink',
  green: 'bg-success text-signal-ink',
}

/** Urgency order: needs you, failed, working, finished. The counter takes the first with a count. */
const PRIORITY: readonly { tone: SignalTone; category: SignalCategory }[] = [
  { tone: 'amber', category: 'needsYou' },
  { tone: 'red', category: 'failedUnread' },
  { tone: 'violet', category: 'inMotion' },
  { tone: 'green', category: 'finishedUnread' },
]

export type AttentionBadgeParts = {
  /** The most urgent state with a count, or null when the signal is idle or unknown. */
  primary: { tone: SignalTone; count: number } | null
  /** The next state with a count, shown as a dot without a number. */
  secondary: SignalTone | null
}

/** What the badge draws for one signal. `categories` limits the states it may show. */
export function attentionBadgeParts(
  signal: ProjectSignal | null | undefined,
  categories: readonly SignalCategory[] = PRIORITY.map((entry) => entry.category),
): AttentionBadgeParts {
  const shown = PRIORITY
    .filter((entry) => categories.includes(entry.category))
    .map((entry) => ({ tone: entry.tone, count: signal?.[entry.category] ?? 0 }))
    .filter((entry) => entry.count > 0)
  return { primary: shown[0] ?? null, secondary: shown[1]?.tone ?? null }
}

/** The categories the phone's Needs you tab shows: a reason to tap, not status. */
export const FOR_YOU_CATEGORIES: readonly SignalCategory[] = ['needsYou', 'failedUnread']

/**
 * The badge. Decorative: the mark's accessible name already spells the counts out in words.
 * `ring` is the surface colour under the badge: its 2px border reads as a cut-out where the
 * counter or dot overhangs the mark. `pointer-events-none`: the badge sits over the mark's link
 * and must not take its click.
 */
export function AttentionBadge({
  signal,
  categories,
  ring = 'border-background',
  countClassName,
  dotClassName,
}: {
  signal: ProjectSignal | null | undefined
  categories?: readonly SignalCategory[] | undefined
  /** The border colour class of both parts: the surface they sit on. */
  ring?: string | undefined
  /** Placement of the counter, merged over the rail's top-right default. */
  countClassName?: string | undefined
  /** Placement of the dot, merged over the rail's bottom-right default. */
  dotClassName?: string | undefined
}) {
  const { primary, secondary } = attentionBadgeParts(signal, categories)
  if (primary === null) return null
  return (
    <>
      <span
        aria-hidden="true"
        data-slot="attention-count"
        data-signal-tone={primary.tone}
        data-count={primary.count}
        className={cn(
          'pointer-events-none absolute -top-[6px] -right-[4px] box-border flex h-[19px] min-w-[19px] items-center justify-center rounded-[10px] border-2 px-[3px] text-xs leading-[14px] font-bold tabular-nums',
          SEGMENT_CLASS[primary.tone],
          ring,
          countClassName,
        )}
      >
        {primary.count > 9 ? '9+' : primary.count}
      </span>
      {secondary ? (
        <span
          aria-hidden="true"
          data-slot="attention-dot"
          data-signal-tone={secondary}
          className={cn(
            'pointer-events-none absolute -right-[3px] -bottom-[3px] box-border size-[11px] rounded-full border-2',
            SEGMENT_CLASS[secondary],
            ring,
            dotClassName,
          )}
        />
      ) : null}
    </>
  )
}
