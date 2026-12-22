import type { SquawkPluginApi } from '@hearsay-tools/squawk/plugin';
import { mergePrCardKind } from './merge-pr-card.ts';
import { prWaitKind } from './pr-wait-kind.ts';
import { reviewThreadsCardKind } from './review-threads-card.ts';
import { prWatchActiveCompletionObligation } from './pr-watch-obligation.ts';

export default function setup(api: SquawkPluginApi): void {
  api.registerWaitKind(prWaitKind);
  api.registerCardKind(mergePrCardKind);
  api.registerCardKind(reviewThreadsCardKind);
  api.registerCompletionObligation(prWatchActiveCompletionObligation);
}
