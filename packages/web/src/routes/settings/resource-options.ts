import { MAX_PARALLEL_MAX, MAX_PARALLEL_MIN } from '@open-mercato/cezar-api-client/contract/resource-limits'

/**
 * Keep the common low counts easy to pick, then offer larger practical host caps without mounting
 * one thousand menu items at once. A loaded custom value remains selectable so round-trips do not
 * turn it into an unknown select value.
 */
export function maxParallelOptions(current?: number) {
  const values = [
    ...Array.from({ length: Math.min(32, MAX_PARALLEL_MAX) - MAX_PARALLEL_MIN + 1 }, (_, i) => i + MAX_PARALLEL_MIN),
  ]
  for (let value = 64; value <= MAX_PARALLEL_MAX; value *= 2) values.push(value)
  if (current !== undefined && current >= MAX_PARALLEL_MIN && current <= MAX_PARALLEL_MAX) values.push(current)
  return [...new Set(values)].sort((a, b) => a - b).map((value) => ({ value: String(value), label: String(value) }))
}
