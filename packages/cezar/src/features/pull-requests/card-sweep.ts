import type { ArchivePullRequestIdentity } from '@hearsay-tools/squawk/plugin/contract';
import { cardPullRequestFromRecord, type SupervisorCard } from '@hearsay-tools/squawk/plugin/contract/cards';
import { REVIEW_THREADS_KIND } from '@hearsay-tools/squawk/plugin/contract/review-threads';
import type { CardSweep } from '../../core/card-kind-registry.ts';
import { mergedPullRequestsByHost } from '../../core/merged-pull-requests.ts';
import { pullRequestKey } from '../../runs/pull-requests.ts';

const MAX_PRS_PER_PROJECT_TICK = 64;
const LINKED_KINDS: ReadonlySet<string> = new Set(['merge_pr', REVIEW_THREADS_KIND, 'manual']);

function linkedPr(card: SupervisorCard): ArchivePullRequestIdentity | undefined {
  if (!LINKED_KINDS.has(card.kind)) return undefined;
  return card.pr ?? cardPullRequestFromRecord(card.effectiveTarget) ?? cardPullRequestFromRecord(card.payload);
}

export const prCardSweep: CardSweep = {
  key(card) {
    const pr = linkedPr(card);
    return pr && pullRequestKey(pr);
  },
  batch() {
    const unique = new Map<string, ArchivePullRequestIdentity>();
    return {
      add(cards, reservedKey) {
        const prs = cards.flatMap(card => card.phase === 'open' ? linkedPr(card) ?? [] : [])
          .filter(pr => pullRequestKey(pr) !== reservedKey);
        if (!prs.length) return 'skip';
        const additions = prs.filter(pr => !unique.has(pullRequestKey(pr)));
        if (unique.size && unique.size + additions.length > MAX_PRS_PER_PROJECT_TICK) return 'defer';
        for (const pr of prs) unique.set(pullRequestKey(pr), pr);
        return unique.size >= MAX_PRS_PER_PROJECT_TICK ? 'full' : 'added';
      },
      async lookup(signal, read = mergedPullRequestsByHost) {
        const merged = await read([...unique.values()], signal);
        return new Set(merged.map(pullRequestKey));
      },
    };
  },
};
