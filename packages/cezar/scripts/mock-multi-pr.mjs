/** Shared content only; each adapter emits it through its own native wire. The turn finishes
 *  through `lifecycle(DONE)`, the caller's squawk_done call. */
import { DONE } from './mock-ci-tool.mjs';
export async function multiPrText(prompt, lifecycle) {
  const refs = prompt.includes('mock:multi-pr-refs-continue')
    ? 'HSQ:PR=813\nHSQ:PR=817'
    : 'HSQ:PR=812\nHSQ:PR=813\nHSQ:PR=814\nHSQ:PR=815\nHSQ:PR=812\nHSQ:PR=816';
  return refs + await lifecycle(DONE);
}
export const unrelatedPr = 'HSQ:PR=999\nCreated a PR: https://github.com/other/repo/pull/999';
