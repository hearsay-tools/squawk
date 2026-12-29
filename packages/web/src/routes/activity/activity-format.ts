/** A coarse span for prose, in the cockpit's one compact format: `34s`, `42m`, `1h 8m` under six
 *  hours, then `7h`, and `5d` from a day on. No space before a unit, never raw minutes past 59. */
export function span(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours >= 24) return `${Math.floor(hours / 24)}d`
  const rest = minutes % 60
  return hours < 6 && rest > 0 ? `${hours}h ${rest}m` : `${hours}h`
}

const CLOCK = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

/** A wall-clock time in the user's time zone: `15:42`. An unparseable value reads as given. */
export function clockOf(iso: string): string {
  const at = Date.parse(iso)
  return Number.isNaN(at) ? iso : CLOCK.format(at)
}

const DAY = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })
const SECONDS = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })

/** The full date, time and time zone of an instant, for the `title` of a relative age. */
export function fullTimeOf(at: number | string): string {
  const ms = typeof at === 'number' ? at : Date.parse(at)
  return Number.isNaN(ms) ? String(at) : `${DAY.format(ms)}, ${SECONDS.format(ms)} ${timeZoneName()}`
}

/** `clockOf` for a deadline: the date too when it falls on another day than `now`, because a timer
 *  can be days away. */
export function deadlineClockOf(iso: string, now: number): string {
  const at = Date.parse(iso)
  const today = Number.isNaN(at) || new Date(at).toDateString() === new Date(now).toDateString()
  return today ? clockOf(iso) : `${DAY.format(at)}, ${clockOf(iso)}`
}

/** The user's time zone name, for the full time of a tooltip. */
function timeZoneName(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}
