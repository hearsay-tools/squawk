import type { ApiRun } from '@open-mercato/cezar-api-client'
import { isOpenCardPhase } from '@open-mercato/cezar-api-client/contract/cards'
import { questionWaits } from '@open-mercato/cezar-api-client/contract/waits'

export interface NeedsYouTab {
  count: number
  blocking: boolean
}

/** Count items, not pills: To do groups several cards. The dock can also show one standalone
 *  ask. Match its shown wait by sequence so a card and its wait count only once, without
 *  loading the transcript or the card view registry into the task layout. */
function needsYouTab(run: ApiRun): NeedsYouTab | undefined {
  const cards = (run.cards ?? []).filter(card => isOpenCardPhase(card.phase))
  const standalone = run.waits?.some(wait => wait.kind === 'human' && questionWaits({ waits: [wait] }) &&
    !cards.some(card => card.kind === 'question' && card.payload.askSeq === wait.askSeq)) ?? false
  const count = cards.length + Number(standalone)
  return count ? { count, blocking: standalone || cards.some(card => card.blocking) } : undefined
}

/** While the run loads the route stays put. On failure Session shows the error. */
export function needsYouState(run: ApiRun | undefined, runFailed: boolean) {
  const items = run ? needsYouTab(run) : undefined
  return { items, available: run || runFailed ? items !== undefined : undefined }
}

export function needsYouCapability(run: ApiRun | undefined, runFailed: boolean): boolean | undefined {
  return needsYouState(run, runFailed).available
}
