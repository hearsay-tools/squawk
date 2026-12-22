import { createHash, randomUUID } from 'node:crypto';
import {
  CardSubmitRefusalError,
  type CardCreateCheck,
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

/**
 * The `review_threads` operator card kind (`.ai/specs/2026-12-22-decision-cards.md` §3). The operator
 * decides on review threads of one pull request; the agent acts on the answer with its own tools.
 * Every step here only reads the forge.
 */

type KnownThread = Exclude<ReviewThreadRead, { state: 'unread' }>;
type Refusal = Extract<CardCreateCheck, { ok: false }>;
type Read = { readonly ok: true; readonly forgeLabel: string; readonly pull: PullRequestReviewThreads } | Refusal;

const refusal = (code: Refusal['code'], message: string): Refusal => ({ ok: false, code, message });
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

async function readThreads(services: CardForgeServices | undefined, { pr, threads }: ReviewThreadsCardInput): Promise<Read> {
  try {
    const project = await services?.resolveProjectForge();
    if (!project) return refusal('unsupported_forge', 'This project has no supported forge remote.');
    const { forge, remote, client } = project;
    if (pullRequestKey({ ...remote, number: pr.number }) !== pullRequestKey(pr)) {
      return refusal('invalid_request', `${pullRequestKey(pr)} is not a pull request of this project (${remote.owner}/${remote.repo}).`);
    }
    if (!client.prReviewThreads) return refusal('unsupported_forge', `Forge \`${forge.id}\` cannot read review threads.`);
    return { ok: true, forgeLabel: forge.label, pull: await client.prReviewThreads(pr.number, threads.map(({ threadId }) => threadId)) };
  } catch (error) {
    return refusal('unavailable', `Squawk could not read the review threads: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Why a new card cannot ask about this thread. */
function createProblem(thread: ReviewThreadRead): string | undefined {
  if (isReviewThreadGone(thread)) return `${thread.threadId} is not a review thread of this pull request.`;
  return thread.state === 'read' && thread.isResolved ? `${thread.threadId} is already resolved.` : undefined;
}

async function checkCreate(input: ReviewThreadsCardInput, services: CardForgeServices | undefined): Promise<CardCreateCheck> {
  if (input.follows !== undefined) return refusal('invalid_request', '`follows` is set by Squawk only.');
  const read = await readThreads(services, input);
  if (!read.ok) return read;
  const { state, threads } = read.pull;
  if (state !== 'open') return refusal('invalid_request', `${pullRequestKey(input.pr)} is ${state}.`);
  const problems = threads.flatMap((thread) => createProblem(thread) ?? []);
  if (problems.length > 0) return refusal('invalid_request', problems.join(' '));
  const unread = threads.flatMap((thread) => (thread.state === 'unread' ? [`${thread.threadId}: ${thread.reason}`] : []));
  return unread.length > 0 ? refusal('unavailable', `${read.forgeLabel} did not answer about ${unread.join(' ')}`) : { ok: true };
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
  const operatorNote = submit[reviewThreadFieldId('note', threadId)]?.trim();
  return {
    ...base,
    outcome: choice.data,
    ...(operatorNote ? { operatorNote } : {}),
    ...(choice.data === 'resolve' && proposal.proposedReply ? { agentReply: proposal.proposedReply } : {}),
  };
}

const LOOK_AGAIN = 'Look again: ';

function followUpOf(card: SupervisorCard, input: ReviewThreadsCardInput, undecided: ReadonlySet<string>): NonNullable<CardExecutionResult['followUp']> {
  const title = card.title.startsWith(LOOK_AGAIN) ? card.title : `${LOOK_AGAIN}${card.title}`;
  return {
    id: randomUUID(),
    title: title.slice(0, CARD_TITLE_MAX).trimEnd(),
    payload: { ...input, threads: input.threads.filter(({ threadId }) => undecided.has(threadId)), follows: card.id },
  };
}

/** What the agent does with each outcome. The text goes in front of the outcome data. */
const INSTRUCTIONS = {
  resolve: '"resolve": post agentReply (your own proposed reply), or a reply that follows operatorNote, then resolve the thread. If this repository does not let you resolve it, only reply, and give the operator the link.',
  return: '"return": do not resolve it. Rework it as operatorNote says.',
  leave: '"leave": do nothing on it.',
} as const;

function summaryOf(input: ReviewThreadsCardInput, pull: PullRequestReviewThreads, outcomes: readonly ReviewThreadOutcome[], followUpId: string | undefined): string {
  const count = (outcome: ReviewThreadOutcome['outcome']) => outcomes.filter((entry) => entry.outcome === outcome).length;
  const choices = reviewThreadChoiceSchema.options.filter((choice) => count(choice) > 0);
  const others = (['changed', 'deleted'] as const).filter((outcome) => count(outcome) > 0);
  return [
    `${plural(outcomes.length, 'review thread')} of ${pullRequestKey(input.pr)}: ${[...choices, ...others].map((outcome) => `${count(outcome)} ${outcome}`).join(', ')}.`,
    ...(pull.state === 'open' ? [] : [`The pull request is ${pull.state} now.`]),
    ...choices.map((choice) => INSTRUCTIONS[choice]),
    ...(count('changed') > 0 ? [`"changed": the thread changed before the operator sent the choices, so its choice does not count. Do nothing on it.${followUpId
      ? ` The card ${followUpId} asks the operator again: do not set a card for this pull request now.` : ''}`] : []),
  ].join(' ');
}

async function decide(
  card: SupervisorCard,
  submit: ReviewThreadsSubmit,
  services: CardForgeServices | undefined,
): Promise<CardExecutionResult> {
  const input = reviewThreadsCardInputSchema.parse(card.payload);
  const read = await readThreads(services, input);
  const unavailable = (message: string) => new CardSubmitRefusalError('threads_unavailable', `${message.replace(/[.\s]+$/, '')}. Nothing was sent. Try again.`);
  if (!read.ok) throw unavailable(read.message);
  const { pull } = read;
  const outcomes = input.threads.map((proposal, index) => {
    const thread = pull.threads.find(({ threadId }) => threadId === proposal.threadId);
    if (!thread || thread.state === 'unread') {
      throw unavailable(`${read.forgeLabel} did not answer about thread ${index + 1}${thread ? `: ${thread.reason}` : '.'}`);
    }
    return outcomeOf(proposal, thread, submit, index + 1);
  });
  const changed = new Set(outcomes.filter(({ outcome }) => outcome === 'changed').map(({ threadId }) => threadId));
  const undecided = pull.threads.filter((thread) => changed.has(thread.threadId) && !isReviewThreadSettled(thread));
  const followUp = pull.state === 'open' && undecided.length > 0
    ? followUpOf(card, input, new Set(undecided.map(({ threadId }) => threadId)))
    : undefined;
  const outcomeData: ReviewThreadsOutcomeData = { threads: outcomes, ...(followUp ? { followUpCardId: followUp.id } : {}) };
  return { outcomeSummary: summaryOf(input, pull, outcomes, followUp?.id), outcomeData, ...(followUp ? { followUp } : {}) };
}

async function checkOpen(card: SupervisorCard, services: CardForgeServices): Promise<CardOpenCheck> {
  const input = reviewThreadsCardInputSchema.safeParse(card.payload);
  const read = input.success ? await readThreads(services, input.data) : undefined;
  if (!read?.ok) return { state: 'unknown' };
  const { state, threads } = read.pull;
  if (state !== 'open') return { state: 'blocked', reason: `The pull request is ${state}.` };
  if (threads.every(isReviewThreadSettled)) return { state: 'blocked', reason: 'Every listed thread is resolved.' };
  return { state: threads.some((thread) => thread.state === 'unread') ? 'unknown' : 'ok' };
}

const CHOICE_LABELS = { resolve: 'Resolve', return: 'Return to the agent', leave: 'Leave' } as const;

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/** The cockpit's `review-threads` view draws these. A choice belongs to one proposal: another reply or
 *  fix gives another label, so an earlier choice is dropped. */
function threadFields({ threadId, recommendation, proposedReply, fixCommit }: ReviewThreadProposal, index: number, preselect: boolean): CardField[] {
  const proposal = [
    ...(proposedReply ? [`The agent's reply: ${proposedReply}`] : []),
    ...(fixCommit ? [`The agent's fix: ${fixCommit}`] : []),
  ].join('\n');
  const version = proposal ? ` (proposal ${createHash('sha256').update(proposal).digest('hex').slice(0, 6)})` : '';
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
      ...(preselect ? { defaultValue: recommendation } : {}),
      required: true,
    },
    { id: reviewThreadFieldId('note', threadId), type: 'text', label: `Note for thread ${index + 1}`, multiline: true },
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

  checkCreate: (input, ctx) => checkCreate(input, ctx.services?.forge),
  checkOpen: (card, ctx) => checkOpen(card, ctx.forge),

  describeUi(input) {
    return {
      view: { id: 'review-threads', props: input },
      fields: input.threads.flatMap((proposal, index) => threadFields(proposal, index, input.follows === undefined)),
      tabLabel: 'Review threads',
      advancedLabel: 'What you saw',
      submitLabel: `Send ${plural(input.threads.length, 'choice')}`,
      dismissLabel: 'Dismiss',
    };
  },

  async execute({ actor, card, submit, services }) {
    if (actor.kind !== 'operator') throw new CardSubmitRefusalError('denied_scope', 'Only an operator can submit review_threads cards.');
    return decide(card, submit, services?.forge);
  },

  /** The submit only reads, so an interrupted one runs again. */
  async reconcileSubmitting(card, ctx) {
    try {
      const submit = reviewThreadsSubmitSchema.parse(card.submittedValues);
      return { state: 'submitted', result: await decide(card, submit, ctx?.services?.forge) };
    } catch (error) {
      return { state: 'open', note: `Your choices on "${card.title}" were not sent: ${error instanceof Error ? error.message : String(error)}` };
    }
  },
};
