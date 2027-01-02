import { createHash, randomUUID } from 'node:crypto';
import {
  CardSubmitRefusalError,
  type CardCreateCheck,
  type CardCreateContext,
  type CardExecutionResult,
  type CardForgeServices,
  type CardKindDefinition,
  type CardOpenCheck,
} from '@hearsay-tools/squawk/plugin';
import { ASK_LIMITS } from '@hearsay-tools/squawk/plugin/contract/ask';
import { CARD_TITLE_MAX, type CardField, type SupervisorCard } from '@hearsay-tools/squawk/plugin/contract/cards';
import { pullRequestKey } from '@hearsay-tools/squawk/plugin/contract/pull-request-urls';
import {
  DELETED_THREAD_SEEN,
  isReviewThreadGone,
  isReviewThreadSettled,
  REVIEW_THREADS_KIND,
  reviewThreadChange,
  reviewThreadChoiceSchema,
  reviewThreadFieldId,
  reviewThreadsCardInputSchema,
  reviewThreadsSubmitSchema,
  type PullRequestReviewThreads,
  type ReviewThreadOutcome,
  type ReviewThreadProposal,
  type ReviewThreadRead,
  type ReviewThreadsCardInput,
  type ReviewThreadsOutcomeData,
  type ReviewThreadsSubmit,
} from '@hearsay-tools/squawk/plugin/contract/review-threads';
import { returnedThreads, reviewAttentionAfter, reviewAttentionCheck } from './review-thread-attention.ts';
import { failed, readThreads, refusal, resolveThread, type Decision } from './review-thread-resolution.ts';

type KnownThread = Exclude<ReviewThreadRead, { state: 'unread' }>;
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** Why a new card cannot ask about this thread. */
function createProblem(thread: ReviewThreadRead): string | undefined {
  if (isReviewThreadGone(thread)) return `${thread.threadId} is not a review thread of this pull request.`;
  return thread.state === 'read' && thread.isResolved ? `${thread.threadId} is already resolved.` : undefined;
}

async function checkCreate(input: ReviewThreadsCardInput, ctx: CardCreateContext): Promise<CardCreateCheck> {
  if (input.threads.some((thread) => thread.retryResolution !== undefined || thread.retryReason !== undefined)) {
    return refusal('invalid_request', 'Only Squawk can set review thread retry fields.');
  }
  if (input.follows !== undefined) return refusal('invalid_request', '`follows` is set by Squawk only.');
  const read = await readThreads(ctx.services?.forge, input);
  if (!read.ok) return read;
  const { state, threads } = read.pull;
  if (state !== 'open') return refusal('invalid_request', `${pullRequestKey(input.pr)} is ${state}.`);
  const problems = threads.flatMap((thread) => createProblem(thread) ?? []);
  if (problems.length > 0) return refusal('invalid_request', problems.join(' '));
  const unread = threads.flatMap((thread) => (thread.state === 'unread' ? [`${thread.threadId}: ${thread.reason}`] : []));
  return unread.length > 0 ? refusal('unavailable', `${read.forgeLabel} did not answer about ${unread.join(' ')}`) : reviewAttentionCheck(input, read.pull, ctx.previous);
}

/** One thread of a submit, in the words of the view, which numbers the threads. */
function outcomeOf(proposal: ReviewThreadProposal, thread: KnownThread, submit: ReviewThreadsSubmit, number: number): ReviewThreadOutcome {
  const { threadId } = proposal;
  const invalid = (message: string) => new CardSubmitRefusalError('invalid_request', message, { status: 400 });
  const seen = submit[reviewThreadFieldId('seen', threadId)];
  if (seen === DELETED_THREAD_SEEN && isReviewThreadGone(thread)) return { threadId, outcome: 'deleted' };
  if (!seen) throw invalid(`The submit does not say what you saw of thread ${number}. Decide on this card in the cockpit.`);
  const url = thread.state === 'read' ? thread.comments[0]!.url : undefined;
  const base = { threadId, ...(url ? { url } : {}) };
  const reason = reviewThreadChange(seen, thread);
  if (reason) return { ...base, outcome: 'changed', reason };
  const choice = reviewThreadChoiceSchema.safeParse(submit[reviewThreadFieldId('choice', threadId)]);
  if (!choice.success) throw invalid(`Choose what to do with thread ${number}.`);
  if (choice.data === 'resolve' && isReviewThreadSettled(thread)) throw invalid(`Thread ${number} is already resolved. Choose another action for it.`);
  if (choice.data === 'resolve') {
    if (!submit[reviewThreadFieldId('actor', threadId)]?.trim()) throw invalid(`Confirm the cockpit login for thread ${number}.`);
    if (proposal.retryResolution && submit[reviewThreadFieldId('reply', threadId)]?.trim()) throw invalid(`Thread ${number} can only retry resolution without a reply.`);
  }
  return privateChoice(base, choice.data, seen, submit);
}

function privateChoice(base: { threadId: string; url?: string }, choice: 'resolve' | 'leave' | 'return', seen: string, submit: ReviewThreadsSubmit): ReviewThreadOutcome {
  const { threadId } = base;
  const operatorNote = submit[reviewThreadFieldId('note', threadId)]?.trim();
  return {
    ...base,
    outcome: choice,
    ...(choice === 'return' && operatorNote ? { operatorNote } : {}),
    ...(choice === 'leave' ? { seen } : {}),
  };
}

const LOOK_AGAIN = 'Look again: ';

function followUpOf(card: SupervisorCard, input: ReviewThreadsCardInput, threads: ReviewThreadProposal[]): NonNullable<CardExecutionResult['followUp']> {
  const title = card.title.startsWith(LOOK_AGAIN) ? card.title : `${LOOK_AGAIN}${card.title}`;
  return {
    id: randomUUID(),
    title: title.slice(0, CARD_TITLE_MAX).trimEnd(),
    payload: { ...input, threads, follows: card.id },
  };
}

function resultOf(card: SupervisorCard, input: ReviewThreadsCardInput, decisions: Decision[], state?: PullRequestReviewThreads['state']): CardExecutionResult {
  const threads = decisions.map(({ outcome }) => outcome);
  const retries = decisions.flatMap(({ retry }) => retry ?? []);
  const followUp = retries.length && (!state || state === 'open') ? followUpOf(card, input, retries) : undefined;
  const outcomeData: ReviewThreadsOutcomeData = { threads, ...(followUp ? { followUpCardId: followUp.id } : {}) };
  const returned = threads.filter(({ outcome }) => outcome === 'return').length;
  const summary = returned
    ? `Rework only the ${plural(returned, 'returned review thread')} of ${pullRequestKey(input.pr)}. Follow each private operatorNote. Do not post or resolve anything.`
    : `Recorded ${plural(threads.length, 'review decision')} for ${pullRequestKey(input.pr)}.`;
  const outcomeSummary = summary + (followUp ? ` A follow-up card asks the operator about ${plural(retries.length, 'thread')}.` : '');
  return { outcomeSummary, outcomeData, ...(followUp ? { followUp } : {}), ...(!returned ? { skipDelivery: true } : {}) };
}

async function decide(card: SupervisorCard, submit: ReviewThreadsSubmit, services: CardForgeServices | undefined, canProceed: () => boolean): Promise<CardExecutionResult> {
  const input = reviewThreadsCardInputSchema.parse(card.payload);
  const read = await readThreads(services, input);
  const unavailable = (message: string) => new CardSubmitRefusalError('threads_unavailable', `${message.replace(/[.\s]+$/, '')}. Nothing was sent. Try again.`);
  if (!read.ok) throw unavailable(read.message);
  const { pull } = read;
  // Validate every choice before the first irreversible action. Never revert after dispatch.
  const decisions = input.threads.map((proposal, index): Decision => {
    const thread = pull.threads.find(({ threadId }) => threadId === proposal.threadId);
    if (!thread || thread.state === 'unread') {
      throw unavailable(`${read.forgeLabel} did not answer about thread ${index + 1}${thread ? `: ${thread.reason}` : '.'}`);
    }
    const outcome = outcomeOf(proposal, thread, submit, index + 1);
    if (outcome.outcome === 'changed' && !isReviewThreadSettled(thread)) return { outcome, retry: proposal };
    return { outcome };
  });
  for (const [index, proposal] of input.threads.entries()) {
    if (decisions[index]!.outcome.outcome !== 'resolve') continue;
    if (pull.state !== 'open' || pull.headSha !== input.expectedHeadSha) {
      decisions[index] = failed(proposal, 'The pull request changed. Check its state and head before resolving.');
      continue;
    }
    decisions[index] = await resolveThread({ input, proposal, services, submit, canProceed });
  }
  return resultOf(card, input, decisions, pull.state);
}

function interruptedResolution(proposal: ReviewThreadProposal, thread: ReviewThreadRead | undefined, submit: ReviewThreadsSubmit): Decision {
  const { threadId } = proposal;
  if (thread?.state === 'read' && thread.isResolved) return { outcome: { threadId, url: thread.comments[0]!.url, outcome: 'changed', reason: 'resolved' } };
  if (thread && isReviewThreadGone(thread)) return { outcome: { threadId, outcome: 'deleted' } };
  const attemptedReply = !!submit[reviewThreadFieldId('reply', threadId)]?.trim();
  return failed(proposal, attemptedReply ? 'Interrupted. A reply may have been posted. Check GitHub before retrying resolution only.' : 'Interrupted. Check GitHub and decide again.', attemptedReply);
}

/** A crash can be either side of any mutation. Observe only; never replay an operator's write.
 *  An unread forge must not reopen an attempted reply or lose private work on another thread. */
async function recover(card: SupervisorCard, submit: ReviewThreadsSubmit, services: CardForgeServices | undefined): Promise<CardExecutionResult> {
  const input = reviewThreadsCardInputSchema.parse(card.payload);
  const read = await readThreads(services, input);
  const pull = read.ok ? read.pull : undefined;
  const decisions = input.threads.map((proposal, index): Decision => {
    const { threadId } = proposal;
    const thread = pull?.threads.find((entry) => entry.threadId === threadId);
    const choice = submit[reviewThreadFieldId('choice', threadId)];
    const seen = submit[reviewThreadFieldId('seen', threadId)];
    if (choice === 'resolve') return interruptedResolution(proposal, thread, submit);
    if (!thread || thread.state === 'unread') {
      if (seen && (choice === 'return' || choice === 'leave')) return { outcome: privateChoice({ threadId }, choice, seen, submit) };
      return failed(proposal, 'Could not verify this thread. Check GitHub and decide again.');
    }
    try {
      const outcome = outcomeOf(proposal, thread, submit, index + 1);
      return outcome.outcome === 'changed' && !isReviewThreadSettled(thread) ? { outcome, retry: proposal } : { outcome };
    } catch (error) {
      // A stale sibling can have had no choice. Never reopen the whole card over it after a possible write.
      if (!input.threads.some((entry) => submit[reviewThreadFieldId('choice', entry.threadId)] === 'resolve')) throw error;
      return failed(proposal, 'Could not verify your choice. Decide again.', false, isReviewThreadSettled(thread));
    }
  });
  return resultOf(card, input, decisions, pull?.state);
}

async function checkOpen(card: SupervisorCard, services: CardForgeServices): Promise<CardOpenCheck> {
  const input = reviewThreadsCardInputSchema.safeParse(card.payload);
  if (!input.success) return { state: 'unknown' };
  const read = await readThreads(services, input.data);
  if (!read.ok) return { state: 'unknown' };
  const { state, threads } = read.pull;
  if (state !== 'open') return { state: 'blocked', reason: `The pull request is ${state}.` };
  if (threads.length !== input.data.threads.length) return { state: 'unknown' };
  if (threads.every(isReviewThreadSettled)) return { state: 'blocked', reason: 'Every listed thread is resolved.' };
  if (threads.some(thread => thread.state === 'unread')) return { state: 'unknown' };
  // A reply may already be public. Refresh this decision in place, never replace the locked proposal.
  const head = read.pull.headSha.toLowerCase();
  if (input.data.expectedHeadSha !== head && /^[0-9a-f]{40}$/.test(head) && input.data.threads.some(thread => thread.retryResolution)) {
    return { state: 'ok', refreshHeadSha: head };
  }
  if (card.attentionAfter && !reviewAttentionAfter(input.data, read.pull)) return { state: 'ok', alert: true };
  return { state: 'ok' };
}

const CHOICE_LABELS = { resolve: 'Resolve', return: 'Return to the agent', leave: 'Leave' } as const;

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/** The cockpit's `review-threads` view draws these. A choice belongs to one proposal: another reply or
 *  fix gives another label, so an earlier choice is dropped. */
function threadFields({ threadId, recommendation, proposedReply, fixCommit }: ReviewThreadProposal, index: number, head: string): CardField[] {
  const proposal = [
    ...(proposedReply ? [`The agent's reply: ${proposedReply}`] : []),
    ...(fixCommit ? [`The agent's fix: ${fixCommit}`] : []),
  ].join('\n');
  const version = ` (proposal ${createHash('sha256').update(head).update(proposal).digest('hex').slice(0, 12)})`;
  return [
    {
      id: reviewThreadFieldId('choice', threadId),
      type: 'single_select',
      label: `Thread ${index + 1}: ${threadId}${version}`,
      options: reviewThreadChoiceSchema.options.map((value) => ({
        value,
        label: value === recommendation ? `${CHOICE_LABELS[value]} (the agent recommends this)` : CHOICE_LABELS[value],
        ...(value === 'resolve' && proposal ? { description: cut(proposal, ASK_LIMITS.description) } : {}),
      })),
      required: true,
    },
    { id: reviewThreadFieldId('note', threadId), type: 'text', label: `Note for thread ${index + 1}`, multiline: true },
    { id: reviewThreadFieldId('reply', threadId), type: 'text', label: `Public reply to thread ${index + 1}`, multiline: true, advanced: true, defaultValue: proposedReply ?? '' },
    { id: reviewThreadFieldId('actor', threadId), type: 'text', label: `Cockpit account for thread ${index + 1}`, advanced: true, defaultValue: '' },
    { id: reviewThreadFieldId('seen', threadId), type: 'text', label: `Latest comment seen in thread ${index + 1}`, required: true, advanced: true },
  ];
}

export const reviewThreadsCardKind: CardKindDefinition<ReviewThreadsCardInput, ReviewThreadsSubmit> = {
  kind: REVIEW_THREADS_KIND,
  authority: 'operator',
  allowBlocking: false,
  allowedNotify: ['always'],
  defaultBlocking: false,
  defaultNotify: 'always',
  inputSchema: reviewThreadsCardInputSchema,
  submitSchema: reviewThreadsSubmitSchema,

  cardKey({ pr }) {
    return `review-threads:${createHash('sha256').update(pullRequestKey(pr)).digest('hex').slice(0, 16)}`;
  },

  checkCreate,
  agentOutcome: returnedThreads,
  checkOpen: (card, ctx) => checkOpen(card, ctx.forge),

  describeUi(input) {
    return {
      view: { id: 'review-threads', props: input },
      fields: input.threads.flatMap((proposal, index) => threadFields(proposal, index, input.expectedHeadSha)),
      tabLabel: 'Review threads',
      advancedLabel: 'What you saw',
      submitLabel: `Send ${plural(input.threads.length, 'choice')}`,
      dismissLabel: 'Dismiss',
    };
  },

  async execute({ actor, card, submit, services, canProceed }) {
    if (actor.kind !== 'operator') throw new CardSubmitRefusalError('denied_scope', 'Only an operator can submit review_threads cards.');
    return decide(card, submit, services?.forge, canProceed ?? (() => false));
  },

  async reconcileSubmitting(card, ctx) {
    try {
      const submit = reviewThreadsSubmitSchema.parse(card.submittedValues);
      return { state: 'submitted', result: await recover(card, submit, ctx?.services?.forge) };
    } catch (error) {
      return { state: 'open', note: `Your choices on "${card.title}" were not sent: ${error instanceof Error ? error.message : String(error)}` };
    }
  },
};
