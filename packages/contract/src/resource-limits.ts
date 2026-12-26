/**
 * Host resource count bounds shared by configuration, API contracts, migrations and the cockpit.
 *
 * No runtime import, so consumers can load these values without loading unrelated schemas.
 */

/** The smallest accepted concurrent-task cap. */
export const MAX_PARALLEL_MIN = 1;
/** The largest accepted concurrent-task cap. */
export const MAX_PARALLEL_MAX = 1_024;
