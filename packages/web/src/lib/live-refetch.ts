import { isCockpitE2e } from './e2e-mode'

/**
 * Every live `refetchInterval` in the cockpit goes through here so e2e mode can pin them
 * in one place (#415). Production passes the interval through unchanged.
 *
 * The cockpit reads live state from the workspace event bus (`api/global-events.tsx`), not from
 * a poll. An interval is only a backstop: for state no event carries, such as host probes or a
 * sign-in in progress, or a slow resync of an index the bus already updates.
 */
export function liveRefetchInterval<T>(interval: T): T {
  // e2e returns `false` at runtime; the identity return type keeps TanStack Query's
  // callback-interval inference (wrapping a function as `T | false` collapsed `query` to `never`).
  return (isCockpitE2e() ? false : interval) as T
}
