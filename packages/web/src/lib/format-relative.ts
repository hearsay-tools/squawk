/** `in 12m`, `in 3h`, `in 2d` — the coarsest whole unit; `now` once the instant has arrived. */
export function relativeIn(fromMs: number, toMs: number): string {
  const delta = toMs - fromMs
  if (!Number.isFinite(delta)) return '—'
  if (delta <= 0) return 'now'
  const minutes = Math.floor(delta / 60_000)
  if (minutes < 1) return 'in <1m'
  if (minutes < 60) return `in ${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `in ${hours}h`
  return `in ${Math.floor(hours / 24)}d`
}
