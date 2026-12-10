import { deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  MAX_WATCH_CURSOR_BYTES,
  prWatchCursorSchema,
  type PrWatchCursor,
  type PrWatchFeedbackDelta,
  type PrWatchReviewDecision,
} from '@open-mercato/cezar-contract/ci-wait';
import {
  PrWaitRefusal,
  type ForgePrFeedbackDelta,
  type ForgePrFeedbackFingerprint,
  type ForgeReviewThreadFingerprint,
} from '../core/forge-pr-wait.ts';

/**
 * Node-ID feedback cursor, compact `cursor` token codec, and explicit `seen` acknowledgement
 * for Standing PR Watch (spec `.ai/specs/2026-12-09-standing-pr-watch.md` §4, Decision D7).
 * Zero login-based or wall-clock suppression; zero hardcoded review-bot names (SC1).
 */

const CURSOR_PREFIX_RAW = 'v1:';
const CURSOR_PREFIX_DEFLATE = 'v1z:';
const MAX_CURSOR_BYTES = MAX_WATCH_CURSOR_BYTES;
const MAX_INFLATED_BYTES = 128 * 1024;
const MAX_REVIEWS = 200;
const MAX_THREADS = 1100;
const MAX_COMMENTS = 200;
const MAX_ACK_IDS = 500;
const NODE_ID_RE = /^[A-Za-z0-9_=+:/-]{1,256}$/;

interface EncodedCursorPayload {
  v: 1;
  d?: PrWatchReviewDecision;
  r: Array<[string, string]>;
  t: Array<[string, number, number, string?]>;
  c: string[];
}

function threadFlags(isResolved: boolean, isOutdated: boolean): number {
  return (isResolved ? 1 : 0) | (isOutdated ? 2 : 0);
}

function emptyCursor(): PrWatchCursor {
  return { reviews: [], threads: [], commentIds: [] };
}

/** True when `cursor` carries an established baseline (from a `v1:`/`v1z:` token or a prior poll).
 *  Raw-ID-only `watch.seen` acks leave `digest` and `reviewDecision` unset so the first poll still seeds PR history. */
export function isCursorBaselineInitialized(cursor: PrWatchCursor | undefined): boolean {
  return cursor?.digest !== undefined || cursor?.reviewDecision !== undefined;
}

function tryEncodePayload(payload: EncodedCursorPayload): string | undefined {
  const json = JSON.stringify(payload);
  const rawBytes = Buffer.byteLength(json, 'utf8');
  if (rawBytes > MAX_INFLATED_BYTES) return undefined;
  if (rawBytes <= 512) {
    const rawToken = `${CURSOR_PREFIX_RAW}${Buffer.from(json, 'utf8').toString('base64url')}`;
    return rawToken.length <= MAX_CURSOR_BYTES ? rawToken : undefined;
  }
  const token = `${CURSOR_PREFIX_DEFLATE}${deflateRawSync(Buffer.from(json, 'utf8')).toString('base64url')}`;
  return token.length <= MAX_CURSOR_BYTES ? token : undefined;
}

/** Encode a cursor snapshot into a compact `v1:` / `v1z:` token for delivery in `watchSnapshot.cursor`.
 *  Always writes `d` (`reviewDecision ?? 'NONE'`) so even an empty-PR token decodes as baseline-initialized,
 *  omits pending `acknowledgedIds` (kept strictly in live persisted state so older tokens never revive consumed acks),
 *  and guarantees both inflated JSON size (`<= MAX_INFLATED_BYTES`) and token length (`<= MAX_CURSOR_BYTES`). */
export function encodeWatchCursor(cursor: PrWatchCursor): string {
  let reviews = cursor.reviews.slice(-MAX_REVIEWS).map(r => [r.id, r.state] as [string, string]);
  let threads = cursor.threads.slice(-MAX_THREADS).map(t => (
    t.latestCommentId
      ? [t.id, threadFlags(t.isResolved, t.isOutdated), t.commentCount, t.latestCommentId]
      : [t.id, threadFlags(t.isResolved, t.isOutdated), t.commentCount]
  ) as [string, number, number, string?]);
  let comments = cursor.commentIds.slice(-MAX_COMMENTS);
  const decision = cursor.reviewDecision ?? 'NONE';
  for (;;) {
    const payload: EncodedCursorPayload = { v: 1, d: decision, r: reviews, t: threads, c: comments };
    const encoded = tryEncodePayload(payload);
    if (encoded !== undefined) return encoded;
    if (!reviews.length && !threads.length && !comments.length) {
      return `${CURSOR_PREFIX_RAW}${Buffer.from(JSON.stringify({ v: 1, d: decision, r: [], t: [], c: [] }), 'utf8').toString('base64url')}`;
    }
    const halve = <T>(arr: readonly T[]): T[] => (arr.length <= 1 ? [] : arr.slice(-Math.floor(arr.length / 2)));
    reviews = halve(reviews);
    threads = halve(threads);
    comments = halve(comments);
  }
}

function parseEncodedPayload(raw: unknown): PrWatchCursor {
  if (!raw || typeof raw !== 'object') throw new Error('cursor payload must be an object');
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1) throw new Error('unsupported cursor version');
  const reviews = Array.isArray(obj.r)
    ? obj.r.map(item => {
        if (!Array.isArray(item) || typeof item[0] !== 'string' || typeof item[1] !== 'string') throw new Error('invalid review tuple');
        return { id: item[0], state: item[1] };
      })
    : [];
  const threads = Array.isArray(obj.t)
    ? obj.t.map(item => {
        if (!Array.isArray(item) || typeof item[0] !== 'string' || typeof item[1] !== 'number' || typeof item[2] !== 'number') {
          throw new Error('invalid thread tuple');
        }
        const flags = item[1];
        const latestCommentId = typeof item[3] === 'string' && item[3].length > 0 ? item[3] : undefined;
        return {
          id: item[0],
          isResolved: (flags & 1) !== 0,
          isOutdated: (flags & 2) !== 0,
          commentCount: item[2],
          ...(latestCommentId ? { latestCommentId } : {}),
        };
      })
    : [];
  const commentIds = Array.isArray(obj.c) ? obj.c.filter((id): id is string => typeof id === 'string') : [];
  // Never restore `acknowledgedIds` from delivery tokens (even legacy tokens carrying `a`):
  // explicit raw node IDs in `watch.seen` are the sole source of new acknowledgements.
  const parsed = prWatchCursorSchema.safeParse({
    ...(typeof obj.d === 'string' ? { reviewDecision: obj.d } : {}),
    reviews,
    threads,
    commentIds,
  });
  if (!parsed.success) throw new Error('cursor failed schema validation');
  return parsed.data;
}

/** Decode a single `v1:` or `v1z:` cursor token, throwing `PrWaitRefusal('invalid_request')` on corruption. */
export function decodeWatchCursor(token: string): PrWatchCursor {
  try {
    let jsonText: string;
    if (token.startsWith(CURSOR_PREFIX_RAW)) {
      jsonText = Buffer.from(token.slice(CURSOR_PREFIX_RAW.length), 'base64url').toString('utf8');
    } else if (token.startsWith(CURSOR_PREFIX_DEFLATE)) {
      const buf = inflateRawSync(Buffer.from(token.slice(CURSOR_PREFIX_DEFLATE.length), 'base64url'), { maxOutputLength: MAX_INFLATED_BYTES });
      jsonText = buf.toString('utf8');
    } else {
      throw new Error('missing cursor prefix');
    }
    return parseEncodedPayload(JSON.parse(jsonText));
  } catch {
    throw new PrWaitRefusal('invalid_request', 'Invalid `watch.seen` cursor token. Pass the `cursor` token from the last watch delivery and/or comma-separated node IDs.');
  }
}

export interface ParsedSeenAck {
  cursor?: PrWatchCursor;
  nodeIds: string[];
}

/**
 * Parse `watch.seen`: accepts a Squawk `cursor` token (`v1:...` / `v1z:...`), comma/whitespace-separated
 * forge node IDs (e.g. self-authored reply/comment/thread IDs), or both together.
 */
export function parseSeenAck(seen: string): ParsedSeenAck {
  const parts = seen.split(/[,\s]+/).map(part => part.trim()).filter(Boolean);
  if (!parts.length) {
    throw new PrWaitRefusal('invalid_request', '`watch.seen` must not be empty. Pass a `cursor` token and/or comma-separated node IDs.');
  }
  let cursor: PrWatchCursor | undefined;
  const nodeIds: string[] = [];
  for (const part of parts) {
    if (part.startsWith(CURSOR_PREFIX_RAW) || part.startsWith(CURSOR_PREFIX_DEFLATE)) {
      const decoded = decodeWatchCursor(part);
      cursor = cursor ? mergeCursors(cursor, decoded) : decoded;
    } else if (NODE_ID_RE.test(part)) {
      nodeIds.push(part);
    } else {
      throw new PrWaitRefusal('invalid_request', 'Invalid token in `watch.seen`. Pass a `cursor` token and/or valid forge node IDs.');
    }
  }
  return { ...(cursor ? { cursor } : {}), nodeIds };
}

function dedupeCapped(items: readonly string[], max: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) { seen.add(item); out.push(item); }
  }
  return out.length > max ? out.slice(-max) : out;
}

/** Monotonic union of two cursors: never regresses newer state already recorded on `base`. */
export function mergeCursors(base: PrWatchCursor | undefined, incoming: PrWatchCursor): PrWatchCursor {
  const prev = base ?? emptyCursor();
  const baseInitialized = isCursorBaselineInitialized(base);
  const reviews = new Map(prev.reviews.map(r => [r.id, r]));
  for (const review of incoming.reviews) {
    if (!reviews.has(review.id)) reviews.set(review.id, review);
  }
  const threads = new Map(prev.threads.map(t => [t.id, t]));
  for (const thread of incoming.threads) {
    // Preserve `base`'s live persisted thread state (comment deletion lowers commentCount; never regress).
    if (!threads.has(thread.id)) {
      threads.set(thread.id, thread);
    }
  }
  const commentIds = dedupeCapped([...prev.commentIds, ...incoming.commentIds], MAX_COMMENTS);
  const reviewDecision = baseInitialized ? prev.reviewDecision : (incoming.reviewDecision ?? prev.reviewDecision);
  return {
    ...prev,
    ...(reviewDecision !== undefined ? { reviewDecision } : {}),
    reviews: [...reviews.values()].slice(-MAX_REVIEWS),
    threads: [...threads.values()].slice(-MAX_THREADS),
    commentIds,
  };
}

/** Merge ONLY feedback snapshot fields from `advanced` onto live `current` cursor, preserving per-head check/conflict/trigger state. */
export function mergeFeedbackIntoCursor(
  current: PrWatchCursor | undefined,
  advanced: PrWatchCursor | undefined,
  baseRefName: string,
): PrWatchCursor {
  const { digest: _oldDigest, acknowledgedIds: _oldAck, ...base } = current ?? emptyCursor();
  if (!advanced) {
    return {
      ...base,
      ...(current?.digest !== undefined ? { digest: current.digest } : {}),
      ...(current?.acknowledgedIds?.length ? { acknowledgedIds: current.acknowledgedIds } : {}),
      baseRefName,
    };
  }
  return {
    ...base,
    ...(advanced.digest !== undefined ? { digest: advanced.digest } : {}),
    ...(advanced.reviewDecision !== undefined ? { reviewDecision: advanced.reviewDecision } : {}),
    reviews: advanced.reviews,
    threads: advanced.threads,
    commentIds: advanced.commentIds,
    ...(advanced.acknowledgedIds?.length ? { acknowledgedIds: advanced.acknowledgedIds } : {}),
    baseRefName,
  };
}

/** Apply an explicit `watch.seen` acknowledgement monotonically onto the existing `seenCursor`. */
export function mergeSeenAck(existing: PrWatchCursor | undefined, seen: string): PrWatchCursor {
  const parsed = parseSeenAck(seen);
  let next = parsed.cursor ? mergeCursors(existing, parsed.cursor) : { ...(existing ?? emptyCursor()) };
  if (parsed.nodeIds.length) {
    const acknowledgedIds = dedupeCapped([...(next.acknowledgedIds ?? []), ...parsed.nodeIds], MAX_ACK_IDS);
    const commentIds = dedupeCapped([...next.commentIds, ...parsed.nodeIds], MAX_COMMENTS);
    next = { ...next, acknowledgedIds, commentIds };
  }
  return next;
}

/** Reconstruct a Level 1 fingerprint from a persisted `seenCursor` so `readFeedback` can skip Level 2 across restarts. */
export function fingerprintFromCursor(cursor: PrWatchCursor | undefined): ForgePrFeedbackFingerprint | undefined {
  if (!cursor?.digest) return undefined;
  const unresolvedThreads = cursor.threads.filter(t => !t.isResolved).length;
  const outdatedThreads = cursor.threads.filter(t => t.isOutdated).length;
  return {
    digest: cursor.digest,
    reviewDecision: cursor.reviewDecision ?? 'NONE',
    reviewThreadsTotal: cursor.threads.length,
    unresolvedThreads,
    outdatedThreads,
    reviewThreads: cursor.threads.map(t => ({
      id: t.id, isResolved: t.isResolved, isOutdated: t.isOutdated, commentCount: t.commentCount,
      ...(t.latestCommentId !== undefined ? { latestCommentId: t.latestCommentId } : {}),
    })),
    reviews: cursor.reviews.map(r => ({
      id: r.id, state: r.state,
      ...(r.submittedAt !== undefined ? { submittedAt: r.submittedAt } : {}),
    })),
    commentsTotal: cursor.commentIds.length,
    commentIds: [...cursor.commentIds],
  };
}

/** Count unresolved threads whose latest comment was explicitly acknowledged by the agent via `seen`. */
export function countAnsweredThreads(
  threads: readonly ForgeReviewThreadFingerprint[],
  acknowledgedIds: ReadonlySet<string>,
): number {
  let count = 0;
  for (const thread of threads) {
    if (!thread.isResolved && thread.latestCommentId && acknowledgedIds.has(thread.latestCommentId)) {
      count++;
    }
  }
  return count;
}

function isThreadAnsweredOrAcknowledged(
  thread: ForgeReviewThreadFingerprint,
  prev: PrWatchCursor['threads'][number] | undefined,
  ackSet: ReadonlySet<string>,
): boolean {
  const latestAcked = thread.latestCommentId !== undefined && ackSet.has(thread.latestCommentId);
  const noNewComment = prev !== undefined && prev.commentCount === thread.commentCount && prev.latestCommentId === thread.latestCommentId;
  // Agent explicitly resolved this thread and acknowledged its thread ID in `seen`: suppress only pure
  // self-resolution (or self-reply + resolution), never a later human reply on the resolved thread or a reopen.
  if (thread.isResolved && ackSet.has(thread.id) && (noNewComment || latestAcked)) return true;
  // Agent replied after any mid-turn comment on this thread (making its acknowledged reply ID the latest comment),
  // as long as the thread's resolution state did not flip externally (a self-resolution was handled above).
  if (latestAcked) {
    const resolutionChanged = prev !== undefined && prev.isResolved !== thread.isResolved;
    if (!resolutionChanged) return true;
  }
  return false;
}

function threadDiffers(
  curr: ForgeReviewThreadFingerprint,
  prev: PrWatchCursor['threads'][number] | undefined,
): boolean {
  if (!prev) return true;
  // Spec §2: wake on new comment or thread resolved/reopened (self-resolution is suppressed via `seen` thread ID);
  // pure `isOutdated` flips (e.g. after the agent pushes a fix) do not wake.
  return (
    curr.isResolved !== prev.isResolved ||
    curr.commentCount !== prev.commentCount ||
    curr.latestCommentId !== prev.latestCommentId
  );
}

export interface FeedbackDiffResult {
  hasUnseen: boolean;
  newFeedback: PrWatchFeedbackDelta;
  answeredThreads: number;
  /** Cursor advanced to include everything observed (for the successor entry after delivery, or silent advance). */
  advancedCursor: PrWatchCursor;
}

interface BoundedFeedbackWindow {
  reviews: ForgePrFeedbackFingerprint['reviews'];
  reviewThreads: ForgePrFeedbackFingerprint['reviewThreads'];
  commentIds: ForgePrFeedbackFingerprint['commentIds'];
}

function boundedFeedbackWindow(fingerprint: ForgePrFeedbackFingerprint): BoundedFeedbackWindow {
  return {
    reviews: fingerprint.reviews.slice(-MAX_REVIEWS),
    reviewThreads: fingerprint.reviewThreads.slice(-MAX_THREADS),
    commentIds: fingerprint.commentIds.slice(-MAX_COMMENTS),
  };
}

function collectNewReviews(
  prev: PrWatchCursor,
  window: BoundedFeedbackWindow,
  delta: ForgePrFeedbackDelta | undefined,
  ackSet: ReadonlySet<string>,
): PrWatchFeedbackDelta['reviews'] {
  const prevReviews = new Map(prev.reviews.map(r => [r.id, r]));
  const deltaReviews = new Map(delta?.reviews.map(r => [r.id, r]) ?? []);
  const out: PrWatchFeedbackDelta['reviews'] = [];
  for (const review of window.reviews) {
    const prior = prevReviews.get(review.id);
    if (prior && prior.state === review.state) continue;
    if (!prior && ackSet.has(review.id)) continue;
    const detail = deltaReviews.get(review.id);
    out.push({
      id: review.id,
      author: detail?.author ?? '?',
      state: review.state,
      ...(review.submittedAt ? { submittedAt: review.submittedAt } : {}),
    });
  }
  return out;
}

function collectNewThreads(
  prev: PrWatchCursor,
  window: BoundedFeedbackWindow,
  delta: ForgePrFeedbackDelta | undefined,
  ackSet: ReadonlySet<string>,
): PrWatchFeedbackDelta['reviewThreads'] {
  const prevThreads = new Map(prev.threads.map(t => [t.id, t]));
  const deltaThreads = new Map(delta?.reviewThreads.map(t => [t.id, t]) ?? []);
  const out: PrWatchFeedbackDelta['reviewThreads'] = [];
  for (const thread of window.reviewThreads) {
    const prior = prevThreads.get(thread.id);
    if (!threadDiffers(thread, prior)) continue;
    if (isThreadAnsweredOrAcknowledged(thread, prior, ackSet)) continue;
    const detail = deltaThreads.get(thread.id);
    out.push({
      id: thread.id,
      isResolved: thread.isResolved,
      isOutdated: thread.isOutdated,
      commentCount: thread.commentCount,
      ...(thread.latestCommentId ? { latestCommentId: thread.latestCommentId } : {}),
      ...(detail?.latestCommentAuthor ? { latestCommentAuthor: detail.latestCommentAuthor } : {}),
    });
  }
  return out;
}

function collectNewComments(
  prev: PrWatchCursor,
  window: BoundedFeedbackWindow,
  delta: ForgePrFeedbackDelta | undefined,
  ackSet: ReadonlySet<string>,
): PrWatchFeedbackDelta['comments'] {
  const prevComments = new Set(prev.commentIds);
  const deltaComments = new Map(delta?.comments.map(c => [c.id, c]) ?? []);
  const out: PrWatchFeedbackDelta['comments'] = [];
  for (const commentId of window.commentIds) {
    if (prevComments.has(commentId) || ackSet.has(commentId)) continue;
    const detail = deltaComments.get(commentId);
    out.push({ id: commentId, author: detail?.author ?? '?' });
  }
  return out;
}

function pruneConsumedResolutionAcks(
  prev: PrWatchCursor,
  threads: readonly PrWatchCursor['threads'][number][],
): string[] | undefined {
  if (!prev.acknowledgedIds?.length) return undefined;
  const prevThreads = new Map(prev.threads.map(t => [t.id, t]));
  const consumed = new Set<string>();
  for (const thread of threads) {
    const prior = prevThreads.get(thread.id);
    // One-shot resolution ack: consume once self-resolution (or a reopen after resolution) is observed.
    if (thread.isResolved || (prior?.isResolved && !thread.isResolved)) {
      consumed.add(thread.id);
    }
  }
  const remaining = prev.acknowledgedIds.filter(id => !consumed.has(id));
  return remaining.length ? remaining : undefined;
}

function advanceReviews(
  prev: PrWatchCursor,
  window: BoundedFeedbackWindow,
  undeliveredIds: ReadonlySet<string>,
): PrWatchCursor['reviews'] {
  const prevMap = new Map(prev.reviews.map(r => [r.id, r]));
  const out: PrWatchCursor['reviews'] = [];
  for (const r of window.reviews) {
    if (undeliveredIds.has(r.id)) {
      const prior = prevMap.get(r.id);
      if (prior) out.push(prior);
      continue;
    }
    out.push({ id: r.id, state: r.state, ...(r.submittedAt ? { submittedAt: r.submittedAt } : {}) });
  }
  return out;
}

function advanceThreads(
  prev: PrWatchCursor,
  window: BoundedFeedbackWindow,
  undeliveredIds: ReadonlySet<string>,
): PrWatchCursor['threads'] {
  const prevMap = new Map(prev.threads.map(t => [t.id, t]));
  const out: PrWatchCursor['threads'] = [];
  for (const t of window.reviewThreads) {
    if (undeliveredIds.has(t.id)) {
      const prior = prevMap.get(t.id);
      if (prior) out.push(prior);
      continue;
    }
    out.push({
      id: t.id, isResolved: t.isResolved, isOutdated: t.isOutdated, commentCount: t.commentCount,
      ...(t.latestCommentId ? { latestCommentId: t.latestCommentId } : {}),
    });
  }
  return out;
}

/** Seed a complete baseline cursor from the first observation (no items treated as unseen). */
export function buildBaselineCursor(
  cursor: PrWatchCursor | undefined,
  fingerprint: ForgePrFeedbackFingerprint,
): PrWatchCursor {
  const prev = cursor ?? emptyCursor();
  const window = boundedFeedbackWindow(fingerprint);
  const empty = new Set<string>();
  const threads = advanceThreads(prev, window, empty);
  const acknowledgedIds = pruneConsumedResolutionAcks(prev, threads);
  const { acknowledgedIds: _oldAck, ...rest } = prev;
  return {
    ...rest,
    digest: fingerprint.digest,
    reviewDecision: fingerprint.reviewDecision,
    reviews: advanceReviews(prev, window, empty),
    threads,
    commentIds: [...window.commentIds],
    ...(acknowledgedIds ? { acknowledgedIds } : {}),
  };
}

/**
 * Build the successor cursor strictly from `prev` plus only the unseen items actually delivered in
 * `deliveredFeedback` (after per-kind caps and any result-size trimming). Omitted unseen items remain
 * pending for the next poll, and `digest` is omitted while undelivered items remain so Level 2 re-runs.
 */
export function buildDeliveredCursor(
  cursor: PrWatchCursor | undefined,
  fingerprint: ForgePrFeedbackFingerprint,
  deliveredFeedback: PrWatchFeedbackDelta | undefined,
): PrWatchCursor {
  const prev = cursor ?? emptyCursor();
  const ackSet = new Set(prev.acknowledgedIds ?? []);
  const window = boundedFeedbackWindow(fingerprint);
  const deliveredReviews = new Set((deliveredFeedback?.reviews ?? []).map(r => r.id));
  const deliveredThreads = new Set((deliveredFeedback?.reviewThreads ?? []).map(t => t.id));
  const deliveredComments = new Set((deliveredFeedback?.comments ?? []).map(c => c.id));
  const undeliveredReviews = new Set(collectNewReviews(prev, window, undefined, ackSet).filter(r => !deliveredReviews.has(r.id)).map(r => r.id));
  const undeliveredThreads = new Set(collectNewThreads(prev, window, undefined, ackSet).filter(t => !deliveredThreads.has(t.id)).map(t => t.id));
  const undeliveredComments = new Set(collectNewComments(prev, window, undefined, ackSet).filter(c => !deliveredComments.has(c.id)).map(c => c.id));
  const decisionChanged = prev.reviewDecision !== undefined
    ? fingerprint.reviewDecision !== prev.reviewDecision
    : fingerprint.reviewDecision !== 'NONE';
  const undeliveredDecision = decisionChanged && !deliveredFeedback?.reviewDecisionChanged;
  const hasUndelivered = undeliveredReviews.size > 0 || undeliveredThreads.size > 0 || undeliveredComments.size > 0 || undeliveredDecision;
  const threads = advanceThreads(prev, window, undeliveredThreads);
  const acknowledgedIds = pruneConsumedResolutionAcks(prev, threads);
  const { digest: _oldDigest, acknowledgedIds: _oldAck, ...rest } = prev;
  const nextDecision = undeliveredDecision ? (prev.reviewDecision ?? 'NONE') : fingerprint.reviewDecision;
  return {
    ...rest,
    ...(!hasUndelivered ? { digest: fingerprint.digest } : {}),
    reviewDecision: nextDecision,
    reviews: advanceReviews(prev, window, undeliveredReviews),
    threads,
    commentIds: window.commentIds.filter(id => !undeliveredComments.has(id)),
    ...(acknowledgedIds ? { acknowledgedIds } : {}),
  };
}

/**
 * Compare a live Level 1 + optional Level 2 feedback observation against `seenCursor`.
 * - Comment edits keep identical node IDs and counts, so they never produce unseen items.
 * - Mid-turn arrivals (`C2`) absent from `seenCursor` remain pending unless answered/resolved and acknowledged.
 * - Both diffing and advancement use the exact same bounded window (`MAX_REVIEWS`/`MAX_THREADS`/`MAX_COMMENTS`).
 */
export function diffFeedbackAgainstCursor(
  cursor: PrWatchCursor | undefined,
  fingerprint: ForgePrFeedbackFingerprint,
  delta?: ForgePrFeedbackDelta,
): FeedbackDiffResult {
  const prev = cursor ?? emptyCursor();
  const ackSet = new Set(prev.acknowledgedIds ?? []);
  const window = boundedFeedbackWindow(fingerprint);
  const newReviews = collectNewReviews(prev, window, delta, ackSet).slice(0, 50);
  const newThreads = collectNewThreads(prev, window, delta, ackSet).slice(0, 100);
  const newComments = collectNewComments(prev, window, delta, ackSet).slice(0, 50);
  const reviewDecisionChanged = prev.reviewDecision !== undefined
    ? fingerprint.reviewDecision !== prev.reviewDecision
    : fingerprint.reviewDecision !== 'NONE';
  const hasUnseen = reviewDecisionChanged || newReviews.length > 0 || newThreads.length > 0 || newComments.length > 0;
  const answeredThreads = countAnsweredThreads(window.reviewThreads, ackSet);
  const newFeedback: PrWatchFeedbackDelta = {
    reviews: newReviews,
    reviewThreads: newThreads,
    comments: newComments,
    ...(reviewDecisionChanged ? { reviewDecisionChanged: true } : {}),
  };
  return { hasUnseen, newFeedback, answeredThreads, advancedCursor: buildDeliveredCursor(prev, fingerprint, newFeedback) };
}

/** Strip per-head check settlement and failure-channel fingerprints when head, base, or check scope changes. */
export function stripCheckCursorState(cursor: PrWatchCursor): PrWatchCursor {
  const {
    checksHeadSha: _ch, checksSettledOutcome: _cs, failedChecksFingerprint: _ff,
    cancelledChecksFingerprint: _cfp, stuckChecksFingerprint: _sfp, stuckCheckKeys: _sk,
    workflowFailureFingerprint: _wf,
    ...rest
  } = cursor;
  return rest;
}
