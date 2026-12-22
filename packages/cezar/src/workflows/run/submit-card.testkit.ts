import type { SubmitCardRequest, SubmitCardResponse } from '@open-mercato/cezar-contract/cards';
import type { CardSubmitOptions } from '../../core/card-kind-registry.ts';
import type { TaskActor } from '../../core/task-actor-policy.ts';
import type { RunStore } from '../../runs/store.ts';

interface CardSubmitter {
  submitCard(runId: string, cardId: string, submission: SubmitCardRequest, actor: TaskActor, opts?: CardSubmitOptions): Promise<SubmitCardResponse>;
}

/** The card's `updatedAt` now, as a page that just drew it sends it. */
export function shownUpdatedAt(store: Pick<RunStore, 'getRun'>, runId: string, cardId: string): string {
  const card = store.getRun(runId)?.cards?.find((entry) => entry.id === cardId);
  if (!card) throw new Error(`no card ${cardId} on run ${runId}`);
  return card.updatedAt;
}

/** Submit the card as it is saved now: the person has read its current content. */
export function submitAsShown(
  submitter: CardSubmitter,
  store: Pick<RunStore, 'getRun'>,
  runId: string,
  cardId: string,
  values: Record<string, unknown>,
  actor: TaskActor,
  opts?: CardSubmitOptions,
): Promise<SubmitCardResponse> {
  return submitter.submitCard(runId, cardId, { updatedAt: shownUpdatedAt(store, runId, cardId), values }, actor, opts);
}
