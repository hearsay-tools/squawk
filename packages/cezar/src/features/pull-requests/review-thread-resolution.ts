import type { CardCreateCheck, CardForgeServices, ForgeProjectClient } from '@hearsay-tools/squawk/plugin';
import { pullRequestKey, pullRequestUrlParts } from '@hearsay-tools/squawk/plugin/contract/pull-request-urls';
import {
  isReviewThreadSettled,
  reviewThreadChange,
  reviewThreadFieldId,
  type PullRequestReviewThreads,
  type ReviewThreadOutcome,
  type ReviewThreadProposal,
  type ReviewThreadRead,
  type ReviewThreadsCardInput,
  type ReviewThreadsSubmit,
} from '@hearsay-tools/squawk/plugin/contract/review-threads';

type Refusal = Extract<CardCreateCheck, { ok: false }>;
type Live = { ok: true; forgeLabel: string; client: ForgeProjectClient; pull: PullRequestReviewThreads };
type Thread = Extract<ReviewThreadRead, { state: 'read' }>;
export type Decision = { outcome: ReviewThreadOutcome; retry?: ReviewThreadProposal };

export const refusal = (code: Refusal['code'], message: string): Refusal => ({ ok: false, code, message });

export async function readThreads(services: CardForgeServices | undefined, { pr, threads }: ReviewThreadsCardInput, window?: 'after-reply'): Promise<Live | Refusal> {
  try {
    const project = await services?.resolveProjectForge();
    if (!project) return refusal('unsupported_forge', 'This project has no supported forge remote.');
    const { forge, remote, client } = project;
    if (pullRequestKey({ ...remote, number: pr.number }) !== pullRequestKey(pr)) {
      return refusal('invalid_request', `${pullRequestKey(pr)} is not a pull request of this project (${remote.owner}/${remote.repo}).`);
    }
    if (!client.prReviewThreads) return refusal('unsupported_forge', `Forge \`${forge.id}\` cannot read review threads.`);
    const key = client.cacheContextKey?.().key;
    const pull = await client.prReviewThreads(pr.number, threads.map(({ threadId }) => threadId), window);
    if (client.cacheContextKey?.().key !== key) return refusal('unavailable', 'The project login or remote changed.');
    const identity = pullRequestUrlParts(pull.url);
    if (!identity || pullRequestKey(identity) !== pullRequestKey(pr)) return refusal('unavailable', 'The forge returned a different pull request.');
    return { ok: true, forgeLabel: forge.label, client, pull };
  } catch (error) {
    return refusal('unavailable', `Squawk could not read the review threads: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A retry after an attempted reply is resolution only, including after any later change of the thread. */
export function failed(proposal: ReviewThreadProposal, message: string, replyAttempted = false, settled = false): Decision {
  const retry = { ...proposal, retryReason: message };
  if (replyAttempted) {
    delete retry.proposedReply;
    retry.retryResolution = true;
  }
  return { outcome: { threadId: proposal.threadId, outcome: 'failed', message }, ...(!settled ? { retry } : {}) };
}

type Request = {
  input: ReviewThreadsCardInput;
  proposal: ReviewThreadProposal;
  services: CardForgeServices | undefined;
  canProceed: () => boolean;
  submit: ReviewThreadsSubmit;
};
type Snapshot = { client: ForgeProjectClient; thread: Thread };

/** Re-resolve the project and read the one thread live immediately before each mutation. */
async function snapshot(request: Request, replied?: { id: string; before: Thread }): Promise<Snapshot | Decision> {
  const { input, proposal, submit, services } = request;
  const { threadId } = proposal;
  const live = await readThreads(services, { ...input, threads: [proposal] }, replied ? 'after-reply' : undefined);
  const fail = (why: string, settled = false) => failed(proposal, replied ? `Reply posted. ${why}` : why, !!replied, settled);
  if (!live.ok) return fail('Could not verify the pull request. Check GitHub and try again.');
  const { pull, client } = live;
  const thread = pull.threads.find((entry) => entry.threadId === threadId);
  if (pull.state !== 'open') return fail(`The pull request is ${pull.state}.`, true);
  if (!thread || thread.state === 'unread') return fail('Could not verify the thread. Check GitHub and try again.');
  if (replied) {
    if (!onlyReplyAdded(thread, replied, submit[reviewThreadFieldId('actor', threadId)])) return fail('The thread changed or the reply is not visible yet. Check GitHub.', isReviewThreadSettled(thread));
  } else {
    const reason = reviewThreadChange(submit[reviewThreadFieldId('seen', threadId)]!, thread);
    if (reason) return { outcome: { threadId, outcome: 'changed', reason }, ...(!isReviewThreadSettled(thread) ? { retry: proposal } : {}) };
  }
  if (pull.headSha !== input.expectedHeadSha) return fail('The pull request head changed. Review the new head before resolving.');
  if (!pull.viewerLogin || pull.viewerLogin !== submit[reviewThreadFieldId('actor', threadId)]) return fail('The cockpit login changed. Check the account and try again.');
  if (thread.state !== 'read' || !thread.viewerCanResolve || !client.mutateReviewThread) return fail('The cockpit account cannot resolve this thread.');
  return { client, thread };
}

/** Compare every previously visible comment, not just the most recent edit timestamp. */
function sameComments(before: Thread, now: Thread, added = 0): boolean {
  return now.commentCount === before.commentCount + added && now.comments.length === before.comments.length + added
    && before.comments.every(({ id, editedAt }, index) => id === now.comments[index]?.id && editedAt === now.comments[index]?.editedAt);
}

/** A concurrent comment, deletion or edit invalidates the operator's decision even after a successful reply. */
function onlyReplyAdded(now: ReviewThreadRead, { id, before }: { id: string; before: Thread }, actor: string | undefined): boolean {
  if (now.state !== 'read' || now.isResolved || !sameComments(before, now, 1)) return false;
  const reply = now.comments.at(-1)!;
  return reply.id === id && reply.author === actor && !reply.editedAt;
}

async function resolve(request: Request, live: Snapshot, posted: boolean): Promise<Decision> {
  const { input, proposal, services, canProceed } = request;
  const { threadId } = proposal;
  const fail = (why: string, settled = false) => failed(proposal, posted ? `Reply posted. ${why}` : why, posted, settled);
  if (!canProceed()) return fail('The submission is no longer active.');
  // The mutation response alone cannot tell us whether the thread is still resolved.
  try { await live.client.mutateReviewThread!(input.pr.number, { action: 'resolve', threadId, canProceed }); } catch { /* verify below */ }
  const after = await readThreads(services, { ...input, threads: [proposal] }, posted ? 'after-reply' : undefined);
  const now = after.ok ? after.pull.threads.find((thread) => thread.threadId === threadId) : undefined;
  if (!after.ok || !now || now.state === 'unread') return fail('Could not confirm resolution. Check GitHub before retrying.');
  if (now.state !== 'read') return fail('The thread is gone.', true);
  if (after.pull.headSha !== input.expectedHeadSha || after.pull.state !== 'open') return fail('The pull request changed. Verify resolution on GitHub.', now.isResolved || after.pull.state !== 'open');
  if (!now.isResolved) return fail('The thread is still open. Check GitHub and retry resolution.');
  if (!sameComments(live.thread, now)) return fail('The thread changed during resolution. Check GitHub.', true);
  return { outcome: { threadId, url: now.comments[0]!.url, outcome: 'resolve' } };
}

/** Only an explicit operator reply can reach this call. No note or proposed text is a fallback. */
export async function resolveThread(request: Request): Promise<Decision> {
  const { input, proposal, canProceed, submit } = request;
  const { threadId } = proposal;
  const before = await snapshot(request);
  if ('outcome' in before) return before;
  const body = submit[reviewThreadFieldId('reply', threadId)];
  if (!body?.trim()) return resolve(request, before, false);
  if (before.thread.viewerCanReply === false) return failed(proposal, 'The cockpit account cannot reply to this thread.');
  const actor = submit[reviewThreadFieldId('actor', threadId)];
  if (before.thread.comments.some((comment) => comment.author === actor && !comment.cut && comment.text === body.trim())) {
    return failed(proposal, 'This account has already posted this reply. Verify it and retry resolution only.', true);
  }
  if (!canProceed()) return failed(proposal, 'The submission is no longer active.');
  let id: string | undefined;
  try {
    const result = await before.client.mutateReviewThread!(input.pr.number, { action: 'reply', threadId, body, canProceed });
    id = result.commentId;
  } catch { /* A missing response does not mean GitHub rejected the reply. */ }
  if (!id) {
    const check = await readThreads(request.services, { ...input, threads: [proposal] });
    const thread = check.ok && check.pull.threads.find((entry) => entry.threadId === threadId);
    const settled = check.ok && (check.pull.state !== 'open' || (!!thread && isReviewThreadSettled(thread)));
    return failed(proposal, 'The reply may have been posted. Check GitHub. Retrying will not post another reply.', true, settled);
  }
  const after = await snapshot(request, { id, before: before.thread });
  return 'outcome' in after ? after : resolve(request, after, true);
}
