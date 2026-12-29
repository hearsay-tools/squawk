/** Anonymous all-30 sample. Only the group, whole seconds since output and stage index remain.
 * Stage: -1 none, then Plan through Deliver in contract order. */
export const flightMix = [
  ['hold', 3016, 0], ['hold', 457, -1], ['run', 2, 3], ['run', 71, 1], ['hold', 111, 1],
  ['hold', 1669, 0], ['hold', 196, 1], ['run', 2, 1], ['run', 6, 1], ['run', 9, 0],
  ['run', 6, 1], ['run', 3, 1], ['hold', 651, 1], ['hold', 2641, 1], ['hold', 16997, 0],
  ['run', 9, 2], ['run', 24, -1], ['run', 84, 1], ['hold', 45060, 0], ['hold', 202, 0],
  ['hold', 206, 1], ['run', 1, 0], ['run', 3, 1], ['hold', 282, 0], ['run', 1, 1],
  ['run', 45, 0], ['hold', 1995, -1], ['hold', 51, 1], ['hold', 31, 2], ['hold', 16795, -1],
] as const

/** At 45 degrees the transparent corners of the rotating sweep reach farthest. */
export const freezeSweepAt45 = `(() => {
  const sweep = document.querySelector('.flight-sweep').getAnimations()[0];
  sweep.pause();
  sweep.currentTime = sweep.effect.getComputedTiming().duration / 8;
})()`
