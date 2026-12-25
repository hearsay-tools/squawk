import { guidance, prInputHelp } from './guidance.ts';
import { findMergeInFlightStandingWatch, PENDING_FINISH_REQUIRED_TRIGGERS, upgradedPendingFinishWakeOn } from './pr-watch-obligation.ts';
import { randomUUID } from 'node:crypto';
import { deriveAttention } from '@hearsay-tools/squawk/plugin/contract/attention';
import { ciWaitResultSchema, formatPrWatchSummaryFacts, type CiPrIdentity, type CiWaitResult } from '@hearsay-tools/squawk/plugin/contract/ci-wait';
import { prWaitEndsAt } from '@hearsay-tools/squawk/plugin/contract/waiting-on';
import type { BuiltInSquawkWaitRequest as SquawkWaitRequest, CiWait, PrWaitEntry, Wait, WaitDisplayRow, WaitDisplayTone, WaitRowActionRequest, WaitVia } from '@hearsay-tools/squawk/plugin/contract';
import { isUserAnsweredKind, waitInputId } from '../../runs/wait-helpers.ts';
import type { WaitDisplayContext, WaitKindRegistration, WaitLifecycle, WaitRequestContext, WaitRowActionContext, WaitRowActionResult, WaitWatchContext } from '../../workflows/run/wait-kind-registry.ts';
import { builtInWaitInputs } from '../../workflows/run/wait-input-descriptors.ts';
import { ENDS_WAITS, WAIT_KINDS, clipWaitSummary, identicalWait, waitSelectors, type BuiltInWaitKindRow } from '../../workflows/run/wait-kinds.ts';
import { CiWatcherSupervisor } from './supervisor.ts';
import { recordBranchPushed } from './head-adoption.ts';
import { mergeSeenAck, stripCheckCursorState } from './standing-cursor.ts';
import {
  buildStandingSuccessor,
  isStandingPrWatch,
  mergeHintDue,
  STANDING_WATCH_MAX_LIFETIME_MS,
  standingChargesWake,
  standingWatchUntil,
} from './standing-triggers.ts';
import type { StandingWatchOutcome, StandingWatchProgressUpdate } from '../../ci-wait/watch-port.ts';

/** The CI watcher still speaks the schema-3 `CiWait`; an open entry is a parked one to it. */
export function ciWatchRequest(wait: PrWaitEntry): CiWait {
  const { id, prUrl, repository, prNumber, headSha, generation, turnId, timeoutSeconds, until, wakeOnConflict, checks, callerHead, registeredAt, deadline } = wait;
  return { id, prUrl, repository, prNumber, headSha, generation, turnId, timeoutSeconds, until, wakeOnConflict, ...(checks ? { checks } : {}), ...(callerHead ? { callerHead } : {}), registeredAt, deadline, phase: 'parked' };
}

/** The `pr` wait kind: one-shot PR waits and chained Standing PR Watches.
 *  The watcher reads each PR through the forge its URL names (`pr-wait-port.ts`). */

type PrRequest = Extract<SquawkWaitRequest, { kind: 'pr' }>;

/** A PR result that leaves the agent nothing to repair (`failedResult`). */
const PR_SUCCESS: ReadonlySet<string> = new Set(['passed', 'merged', 'no_checks', 'skipped']);
const PR_UNTIL_TEXT = {
  checks: { summary: 'CI for', footer: 'CI', resultText: (wait: PrWaitEntry) => `CI wait observation ${wait.id} for ${wait.prUrl}. External data follows: ${JSON.stringify(wait.result)}. "startup_failure" means a workflow run on this head ended before it created a job; the diagnostic names the run. This observation is not merge approval or task completion. Reported checks may not include every expected workflow. Duplicate observations retain this ID.` },
  merge: { summary: 'merge of', footer: 'merge', resultText: (wait: PrWaitEntry) => `PR wait observation ${wait.id} for ${wait.prUrl} (until merge). External data follows: ${JSON.stringify(wait.result)}. "merged" means the forge reports the PR merged and "closed" that it closed without merging; any other outcome means this wait did not confirm a merge, not that the PR is unmerged. Duplicate observations retain this ID.` },
};

/** Added once per head when the wake shows a pull request that can merge and nobody merging it (hearsay-tools/squawk#5288). */
const MERGE_HINT = 'This pull request can merge now and nobody is merging it. If a human must merge it, attach a merge_pr card with squawk_action, with a decision brief for this head. If you merge it, do that now.';

function standingResultText(wait: PrWaitEntry): string {
  const trigger = wait.result?.watchTrigger ?? wait.result?.outcome ?? 'deadline';
  const text = `Standing PR watch observation ${wait.id} (watch ${wait.watchId}, trigger ${trigger}) for ${wait.prUrl}. External data follows: ${JSON.stringify(wait.result)}. Pass \`watch.seen\` with the snapshot's \`cursor\` (and any reply/comment IDs you wrote) when updating the watch. Only "merged" confirms a merge. Inspect external data before acting; duplicate observations retain this ID.`;
  return mergeHintDue(wait, wait.result) ? `${text} ${MERGE_HINT}` : text;
}

function prSummary(wait: PrWaitEntry): string {
  if (isStandingPrWatch(wait)) {
    return clipWaitSummary(`watching ${wait.repository}#${wait.prNumber} (${(wait.wakeOn ?? []).join(', ')})`);
  }
  return clipWaitSummary(`${PR_UNTIL_TEXT[wait.until].summary} ${wait.repository}#${wait.prNumber}`);
}

function prFooterItem(wait: PrWaitEntry): string {
  if (isStandingPrWatch(wait)) {
    return `PR watch ${wait.id} for ${wait.repository}#${wait.prNumber} (wake_on: ${(wait.wakeOn ?? []).join(', ')}), deadline ${prWaitEndsAt(wait)}`;
  }
  return `${PR_UNTIL_TEXT[wait.until].footer} wait ${wait.id} for ${wait.repository}#${wait.prNumber}, deadline ${wait.deadline}`;
}

/** One PR, however the agent spelled it: case-insensitive, trailing slash ignored, `/pulls/N` normalized to `/pull/N`. */
export function normalizePrUrl(url: string): string {
  return url.replace(/\/+$/, '').replace(/\/pulls\/([1-9][0-9]*)$/i, '/pull/$1').toLowerCase();
}

export function prWaitEntry(identity: CiPrIdentity, parsed: PrRequest, via: WaitVia, generation: string, turnId: string, now: number): PrWaitEntry {
  const callerHead = parsed.head_sha !== undefined && parsed.head_sha.toLowerCase() !== identity.headSha.toLowerCase();
  // A pushed head GitHub does not show yet is watched until GitHub catches up (hearsay-tools/squawk#3972).
  const base = {
    ...identity,
    ...(callerHead ? { headSha: parsed.head_sha!.toLowerCase(), callerHead: true as const } : {}),
    id: randomUUID(), kind: 'pr' as const, source: 'agent' as const, via, generation, turnId,
    timeoutSeconds: parsed.timeout_seconds, registeredAt: new Date(now).toISOString(), phase: 'open' as const,
    ...(parsed.note === undefined ? {} : { note: parsed.note }),
  };
  if (parsed.watch) {
    const wakeOn = [...parsed.watch.wake_on];
    const expiresAt = now + STANDING_WATCH_MAX_LIFETIME_MS;
    const deadlineMs = Math.min(now + parsed.timeout_seconds * 1000, expiresAt);
    const seenCursor = parsed.watch.seen !== undefined ? mergeSeenAck(undefined, parsed.watch.seen) : undefined;
    return {
      ...base,
      until: standingWatchUntil(wakeOn),
      wakeOnConflict: wakeOn.includes('conflict') || wakeOn.includes('merge_blocked'),
      checks: parsed.watch.checks ?? 'required',
      deadline: new Date(deadlineMs).toISOString(),
      watchId: randomUUID(),
      wakeOn,
      ...(seenCursor ? { seenCursor } : {}),
      watchWakeCount: 0,
      watchExpiresAt: new Date(expiresAt).toISOString(),
    };
  }
  return {
    ...base,
    until: parsed.until,
    wakeOnConflict: parsed.wake_on_conflict,
    checks: parsed.checks,
    deadline: new Date(now + parsed.timeout_seconds * 1000).toISOString(),
  };
}

function updatedStandingEntry(existing: PrWaitEntry, parsed: PrRequest, generation: string, turnId: string, now: number): PrWaitEntry {
  const watch = parsed.watch!;
  const wakeOn = [...watch.wake_on];
  const expiresMs = existing.watchExpiresAt ? Date.parse(existing.watchExpiresAt) : now + STANDING_WATCH_MAX_LIFETIME_MS;
  const deadlineMs = Math.min(now + parsed.timeout_seconds * 1000, expiresMs);
  const newHead = parsed.head_sha?.toLowerCase();
  const headChanged = newHead !== undefined && newHead !== existing.headSha.toLowerCase();
  const nextChecks = watch.checks ?? existing.checks ?? 'required';
  const checksScopeChanged = nextChecks !== (existing.checks ?? 'required');
  let nextCursor = watch.seen !== undefined ? mergeSeenAck(existing.seenCursor, watch.seen) : existing.seenCursor;
  if (headChanged && nextCursor) {
    const { conflictHeadSha: _cf, ...rest } = stripCheckCursorState(nextCursor);
    nextCursor = { ...rest, firedTriggersHeadSha: newHead, firedTriggers: [] };
  } else if (checksScopeChanged && nextCursor) {
    nextCursor = stripCheckCursorState(nextCursor);
  }
  const { callerHead: _oldCallerHead, blockerFingerprint: _oldFp, blockerFirstSeenAt: _oldFirst, ...base } = existing;
  return {
    ...base,
    // The rule of `repeatRegistration`: a new note replaces the note, and an update without one keeps it.
    ...(parsed.note === undefined ? {} : { note: parsed.note }),
    generation,
    turnId,
    timeoutSeconds: parsed.timeout_seconds,
    deadline: new Date(deadlineMs).toISOString(),
    until: standingWatchUntil(wakeOn),
    wakeOnConflict: wakeOn.includes('conflict') || wakeOn.includes('merge_blocked'),
    checks: nextChecks,
    wakeOn,
    ...(headChanged
      ? { headSha: newHead, callerHead: true as const, registeredAt: new Date(now).toISOString() }
      : {
          ...(existing.callerHead ? { callerHead: true as const } : {}),
          ...(existing.blockerFingerprint !== undefined ? { blockerFingerprint: existing.blockerFingerprint } : {}),
          ...(existing.blockerFirstSeenAt !== undefined ? { blockerFirstSeenAt: existing.blockerFirstSeenAt } : {}),
        }),
    ...(nextCursor ? { seenCursor: nextCursor } : {}),
  };
}

export const PR_WAIT_ROW: BuiltInWaitKindRow<'pr'> = {
  ...waitSelectors('pr'),
  capNote: (wait, maxAutoContinues) => `automatic PR watch wake-up cap reached (${maxAutoContinues}); PR wait ${wait.id} cancelled`,
  deliveryLabel: () => [],
  summary: wait => prSummary(wait as PrWaitEntry),
  resultText: wait => {
    const pr = wait as PrWaitEntry;
    return isStandingPrWatch(pr) ? standingResultText(pr) : PR_UNTIL_TEXT[pr.until].resultText(pr);
  },
  footerItem: wait => prFooterItem(wait as PrWaitEntry),
  footerKinds: [{ order: 0, text: 'CI' }],
  resolve: (latest, result, _observed, resolvedAt) => ({ ...latest as PrWaitEntry, phase: 'resolved', resolvedAt, result: (result as CiWaitResult | undefined) ?? { outcome: 'deadline', headSha: (latest as PrWaitEntry).headSha, observedAt: resolvedAt, checks: [], totalChecks: 0, truncated: false } }),
  inputId: waitInputId,
  entry: prWaitEntry,
  duplicate: (wait, request) => {
    if (request.kind !== 'pr' || wait.kind !== 'pr') return false;
    // Standing watches upsert in `registerPrWait` instead of deduplicating as immutable repeats.
    if ('watch' in request && request.watch !== undefined) return false;
    if (isStandingPrWatch(wait)) return false;
    return normalizePrUrl(wait.prUrl) === normalizePrUrl(request.pr) && wait.until === (request.until ?? 'checks')
      && wait.wakeOnConflict === (request.wake_on_conflict ?? true)
      && (wait.checks ?? 'all') === (request.checks ?? 'required')
      && (request.head_sha === undefined || request.head_sha.toLowerCase() === wait.headSha.toLowerCase());
  },
  canonicalize: request => {
    if (request.kind !== 'pr') return;
    request.pr = normalizePrUrl(request.pr);
    if (request.watch) request.watch = { ...request.watch, wake_on: [...request.watch.wake_on].sort() };
  },
  repeatTimeout: wait => 'timeoutSeconds' in wait ? wait.timeoutSeconds : undefined,
  requestedTimeout: request => 'timeout_seconds' in request ? request.timeout_seconds : undefined,
  answerKind: () => 'pr',
  hasDeadline: () => true,
  registration: 'handler', requestKinds: ['pr'],
  delegation: false,
  userAnswers: isUserAnsweredKind('pr'),
  holdsConversationInput: wait => !isStandingPrWatch(wait as PrWaitEntry),
  runnerResumeCancels: [],
  chargesWake: wait => standingChargesWake(wait as PrWaitEntry),
  refusesSpentBudget: false, holdsSession: false, cancellable: true, timersDisabled: false,
  failedResult: wait => !PR_SUCCESS.has((wait as PrWaitEntry).result?.outcome ?? 'deadline'),
  deadline: 'required',
  keepsSlot: wait => !isStandingPrWatch(wait as PrWaitEntry),
  cancels: ENDS_WAITS, resolves: [
    { trigger: 'the checks in scope settle, stay queued for 15 observed minutes, or the head changes; a merge wait: merged, closed or a conflict; a standing watch: any armed wake_on trigger, merged, closed, wake_cap or 7-day expiry', firedBy: 'watcher' },
    { trigger: 'the deadline (1 to 7,200 s, default 1,800) or a fatal forge error', firedBy: 'watcher' },
  ],
  displayOwesResult: true,
  displayLastSettled: { order: 1, clearedByError: true },
  describe: (wait, context) => describePrWait(wait as PrWaitEntry, context),
  act: (wait, request, context) => actOnPrWait(wait as PrWaitEntry, request, context),
};

const PR_GOOD_OUTCOMES = new Set<CiWaitResult['outcome']>(['passed', 'merged']);
const PR_NEUTRAL_OUTCOMES = new Set<CiWaitResult['outcome']>(['cancelled', 'head_changed']);
const PR_RUNG_LABELS: Readonly<Record<string, string>> = {
  'waiting-for-ci': 'Waiting for CI',
  'waiting-for-merge': 'Waiting for merge',
  'waiting-for-feedback': 'Waiting for feedback',
};

function shortCommitSha(sha: string | undefined): string {
  return sha ? sha.slice(0, 7) : 'unknown';
}

function openPrDisplayLabel(wait: PrWaitEntry, context: WaitDisplayContext, merge: boolean, noun: string): string {
  if (context.owed) return context.owedLabel(`${noun} result ready`);
  if (wait.watchId) {
    if (context.run.pendingFinish?.watchId === wait.watchId) return 'Waiting for merge · Will finish on merge';
    if (wait.wakeOn?.length) {
      const attention = deriveAttention({ status: 'waiting', waits: [wait] });
      const mapped = PR_RUNG_LABELS[attention.rung];
      if (mapped) return mapped;
      if (attention.label) return attention.label.charAt(0).toUpperCase() + attention.label.slice(1);
    }
  }
  return merge ? 'Waiting for merge' : 'Waiting for CI';
}

function settledPrDisplayLabel(wait: PrWaitEntry, merge: boolean, noun: string): string {
  if (wait.phase === 'cancelled') return `${noun} wait cancelled`;
  const result = wait.result;
  if (!result) return `${noun} wait unavailable`;
  const outcomes: Record<CiWaitResult['outcome'], string> = {
    passed: 'CI checks passed — observed checks only; not merge approval',
    stuck: 'CI checks stuck in queue — inspect the PR checks',
    failed: 'CI checks failed — inspect the PR checks',
    conflicting: merge ? 'PR has merge conflicts — inspect the PR; not merged' : 'PR has merge conflicts — inspect the PR; not merge approval',
    cancelled: merge ? 'Merge wait cancelled' : 'CI wait cancelled',
    skipped: 'CI checks skipped — inspect the PR checks',
    no_checks: 'No CI checks found — inspect the PR workflows',
    startup_failure: 'CI workflow never started — inspect the PR workflows',
    deadline: merge ? 'Merge wait timed out — merge not confirmed' : 'CI wait timed out — inspect the PR checks',
    error: merge ? 'Merge wait unavailable — inspect access and the PR' : 'CI wait unavailable — inspect access and the PR checks',
    head_changed: `CI head changed — ${shortCommitSha(result.headSha)} → ${shortCommitSha(result.observedHeadSha)}`,
    merged: 'PR merged',
    closed: 'PR closed without merge — inspect the PR',
    blocked: 'Merge blocked — inspect the PR; not merged',
    feedback: 'New PR feedback received — inspect the PR',
    wake_cap: 'Standing PR watch reached its 20-wake safety cap — inspect the PR',
  };
  return outcomes[result.outcome];
}

function prDisplayTone(wait: PrWaitEntry, settled: boolean): WaitDisplayTone | undefined {
  if (!settled || wait.phase === 'cancelled' || !wait.result) return undefined;
  if (PR_NEUTRAL_OUTCOMES.has(wait.result.outcome)) return undefined;
  return PR_GOOD_OUTCOMES.has(wait.result.outcome) ? 'success' : 'danger';
}

const STOP_WATCHING_ACTION = { id: 'stop-watching', label: 'Stop watching PR' };

function describePrWait(wait: PrWaitEntry, context: WaitDisplayContext): WaitDisplayRow[] {
  const merge = wait.until !== 'checks';
  const noun = merge ? 'Merge' : 'CI';
  const label = context.settled
    ? settledPrDisplayLabel(wait, merge, noun)
    : openPrDisplayLabel(wait, context, merge, noun);
  const at = context.owed
    ? undefined
    : !context.settled
      ? prWaitEndsAt(wait)
      : wait.phase === 'cancelled'
        ? wait.cancelledAt
        : wait.result?.observedAt;
  const tone = prDisplayTone(wait, context.settled);
  const facts = formatPrWatchSummaryFacts(wait.lastObservationSummary);
  return [{
    id: wait.id,
    waitId: wait.id,
    icon: 'pr',
    slot: 'ci-wait-status',
    kind: 'pr',
    label: context.clip(label),
    ...(facts.length > 0 ? { detail: context.clip(facts.join(' · ')) } : {}),
    link: { kind: 'external', label: context.clip(`${wait.repository}#${wait.prNumber}`), url: wait.prUrl },
    ...(at ? { at } : {}),
    ...(context.owed ? { owed: true } : {}),
    ...(tone ? { tone } : {}),
    ...(wait.watchId && wait.phase === 'open' && !context.settled && !context.owed ? { actions: [STOP_WATCHING_ACTION] } : {}),
  }];
}

/** The operator's one PR action: end the Standing PR Watch chain this row belongs to. */
function actOnPrWait(wait: PrWaitEntry, request: WaitRowActionRequest, context: WaitRowActionContext): WaitRowActionResult {
  if (request.actionId !== STOP_WATCHING_ACTION.id || !wait.watchId) {
    return { ok: false, status: 409, code: 'action_not_available', error: 'This action is no longer available.' };
  }
  return context.withdraw();
}

function applyProgressUpdate(current: PrWaitEntry, update: StandingWatchProgressUpdate): PrWaitEntry {
  const { blockerFingerprint: _oldFp, blockerFirstSeenAt: _oldFirst, ...base } = current;
  const nextFp = update.blockerFingerprint === undefined ? current.blockerFingerprint : (update.blockerFingerprint ?? undefined);
  const nextFirst = update.blockerFirstSeenAt === undefined ? current.blockerFirstSeenAt : (update.blockerFirstSeenAt ?? undefined);
  return {
    ...base,
    ...(update.headSha ? { headSha: update.headSha } : {}),
    ...(update.deadline ? { deadline: update.deadline } : {}),
    ...(update.seenCursor ? { seenCursor: update.seenCursor } : {}),
    ...(nextFp !== undefined ? { blockerFingerprint: nextFp } : {}),
    ...(nextFirst !== undefined ? { blockerFirstSeenAt: nextFirst } : {}),
    lastObservedAt: update.lastObservedAt,
    lastObservationSummary: update.lastObservationSummary,
  };
}

function armStandingPrWatch(context: WaitWatchContext, wait: PrWaitEntry): void {
  const supervisor = context.host.ciSupervisor();
  const settle = (outcome: StandingWatchOutcome) => {
    if (context.disposed() || context.signal.aborted) return;
    watching.delete(context);
    const parsed = ciWaitResultSchema.safeParse(outcome.result);
    const result = parsed.success ? parsed.data : {
      outcome: 'error' as const, headSha: wait.headSha, observedAt: new Date().toISOString(),
      checks: [], totalChecks: 0, truncated: false,
      diagnostic: 'Standing PR watcher returned an invalid observation; inspect the PR and register a new watch.',
    };
    const latest = (context.store.getRun(context.runId)?.waits?.find(w => w.id === wait.id) as PrWaitEntry | undefined) ?? wait;
    const successor = parsed.success ? buildStandingSuccessor(latest, result, outcome.nextState, Date.now()) : undefined;
    context.resolve(result, undefined, successor);
  };
  const onPersistProgress = (update: StandingWatchProgressUpdate) => {
    if (context.disposed() || context.signal.aborted) return;
    const current = context.store.getRun(context.runId)?.waits?.find(w => w.id === wait.id) as PrWaitEntry | undefined;
    if (!current || current.phase !== 'open') return;
    try {
      context.refresh(current, applyProgressUpdate(current, update), { restart: false });
      if (update.headSha && update.headSha !== current.headSha) {
        context.store.eventLog.appendEvent(context.runId, {
          type: 'note',
          message: `PR watch ${current.repository}#${current.prNumber} now follows head ${update.headSha.slice(0, 7)} (was ${current.headSha.slice(0, 7)}): the new head is a commit of this task's worktree`,
        });
      }
    } catch {
      // Progress snapshot persistence is best-effort; transient DB or ownership errors must not terminate the watch.
    }
  };
  if (!supervisor.watchStanding) {
    settle({
      result: { outcome: 'error', headSha: wait.headSha, observedAt: new Date().toISOString(), checks: [], totalChecks: 0, truncated: false, diagnostic: 'Standing PR watcher unavailable; register a new watch.' },
      nextState: { headSha: wait.headSha, lastObservedAt: new Date().toISOString(), terminal: true },
    });
    return;
  }
  void supervisor.watchStanding(wait, context.signal, {
    worktreeDir: context.worktreeDir(),
    onPersistProgress,
  }).then(settle, () => settle({
    result: { outcome: 'error', headSha: wait.headSha, observedAt: new Date().toISOString(), checks: [], totalChecks: 0, truncated: false, diagnostic: 'Standing PR watcher unavailable; inspect the pull request and retry.' },
    nextState: { headSha: wait.headSha, lastObservedAt: new Date().toISOString(), terminal: true },
  }));
}

/** One CI watch per armed wait. The engine aborts its signal when it disarms the wait. */
const watching = new WeakSet<WaitWatchContext>();
const ciWatch: WaitLifecycle = {
  arm(context) {
    if (watching.has(context)) return;
    watching.add(context);
    const wait = context.wait as PrWaitEntry;
    if (isStandingPrWatch(wait)) {
      armStandingPrWatch(context, wait);
      return;
    }
    const settle = (result: CiWaitResult) => {
      if (context.disposed() || context.signal.aborted) return;
      watching.delete(context);
      const parsed = ciWaitResultSchema.safeParse(result);
      context.resolve(parsed.success ? parsed.data : { outcome: 'error', headSha: wait.headSha,
        observedAt: new Date().toISOString(), checks: [], totalChecks: 0, truncated: false,
        diagnostic: 'CI watcher returned an invalid observation; inspect the PR and register a new wait.' });
    };
    void context.host.ciSupervisor().watch(ciWatchRequest(wait), context.signal).then(settle, () => settle({ outcome: 'error', headSha: wait.headSha,
      observedAt: new Date().toISOString(), checks: [], totalChecks: 0, truncated: false,
      diagnostic: 'CI watcher unavailable; inspect the pull request and retry the wait.' }));
  },
  disarm(context, reason) {
    const wait = context.wait as PrWaitEntry;
    if (!isStandingPrWatch(wait) || !wait.watchId) return;
    if (reason === 'disposed' || reason === 'cancelled') {
      context.host.ciSupervisor().releaseStandingWatch?.(wait.watchId, wait.id);
      return;
    }
    if (reason === 'refreshed') return;
    const stillOpenForChain = (context.store.getRun(context.runId)?.waits ?? []).some(
      entry => entry.kind === 'pr' && entry.phase === 'open' && entry.watchId === wait.watchId,
    );
    if (!stillOpenForChain) {
      context.host.ciSupervisor().releaseStandingWatch?.(wait.watchId);
    }
  },
};

function findOpenStandingWatch(waits: readonly Wait[] | undefined, prUrl: string): PrWaitEntry | undefined {
  const normalized = normalizePrUrl(prUrl);
  return (waits ?? []).find((wait): wait is PrWaitEntry =>
    wait.kind === 'pr' && wait.phase === 'open' && isStandingPrWatch(wait) && normalizePrUrl(wait.prUrl) === normalized);
}

function resolveInFlightPr(
  context: WaitRequestContext,
  turnId: string,
  key: string,
  timeoutSeconds: number,
  lookup: (signal: AbortSignal) => Promise<CiPrIdentity>,
  finish: (identity: CiPrIdentity) => Wait,
): Promise<Wait> {
  return context.inFlight(key, timeoutSeconds, async signal => {
    const assertLookupCurrent = () => {
      context.assertCanRegister();
      if (signal.aborted) context.refuse('registration_aborted');
      if (context.state.waitIdentity.ciTurnId !== turnId) context.refuse('turn_changed');
    };
    const identity = await lookup(signal).catch((error: unknown) => {
      assertLookupCurrent();
      throw error;
    });
    assertLookupCurrent();
    return finish(identity);
  });
}

const pendingStandingUpserts = new WeakMap<object, Map<string, Promise<Wait>>>();
function serializeStandingUpsert(store: object, key: string, action: () => Promise<Wait>): Promise<Wait> {
  let pending = pendingStandingUpserts.get(store);
  if (!pending) { pending = new Map(); pendingStandingUpserts.set(store, pending); }
  const prior = pending.get(key);
  const next = prior ? prior.catch(() => undefined).then(action) : action();
  pending.set(key, next);
  void next.finally(() => { if (pending.get(key) === next) pending.delete(key); }).catch(() => undefined);
  return next;
}

async function registerStandingPrWait(pr: PrRequest, context: WaitRequestContext): Promise<Wait> {
  const turnId = context.turnId();
  const watch = pr.watch!;
  if (watch.seen !== undefined) mergeSeenAck(undefined, watch.seen); // validate early before any forge lookup
  const supervisor = context.host.ciSupervisor();
  const normalizedUrl = normalizePrUrl(pr.pr);
  const lockKey = `${context.runId}\n${normalizedUrl}`;
  return serializeStandingUpsert(context.store, lockKey, () => {
    const existing = findOpenStandingWatch(context.store.getRun(context.runId)?.waits, pr.pr);
    // Unique in-flight key inside the per-PR serializer so overlapping upserts with different triggers/timeouts apply in order.
    const inFlightKey = `${context.runId}\nstanding\n${normalizedUrl}\n${randomUUID()}`;
    return resolveInFlightPr(
      context,
      turnId,
      inFlightKey,
      pr.timeout_seconds,
      signal => supervisor.resolveStanding
        ? supervisor.resolveStanding(pr.pr, watch.wake_on, signal, existing?.watchId)
        : supervisor.resolve(pr.pr, signal, standingWatchUntil(watch.wake_on)),
      identity => {
        const current = findOpenStandingWatch(context.store.getRun(context.runId)?.waits, identity.prUrl);
        if (current) {
          const next = updatedStandingEntry(current, pr, context.generation, turnId, Date.now());
          return context.refresh(current, next);
        }
        if (!context.hasRoom(context.store.getRun(context.runId) ?? {})) context.refuse('capacity');
        if (supervisor.canRegisterStandingWatch && !supervisor.canRegisterStandingWatch()) context.refuse('capacity');
        return context.open(prWaitEntry(identity, pr, context.via, context.generation, turnId, Date.now()));
      },
    );
  });
}

/**
 * Open or upsert a PR wait (hearsay-tools/cezarion#1233, hearsay-tools/squawk#5189).
 * Standing watches (`watch` present) upsert one chained watch per `(run, PR)` via `WaitEngine.refresh`.
 * One-shot waits (`until: "checks" | "merge"`) return an identical open wait unchanged.
 */
async function registerPrWait(pr: PrRequest, context: WaitRequestContext): Promise<Wait> {
  if (pr.watch) return registerStandingPrWait(pr, context);
  const turnId = context.turnId();
  const repeated = context.repeatOrRefuseFull(turnId);
  if (repeated) return repeated;
  const key = `${context.runId}\n${normalizePrUrl(pr.pr)}\n${pr.until}\n${pr.wake_on_conflict}\n${pr.checks}`;
  return resolveInFlightPr(
    context,
    turnId,
    key,
    pr.timeout_seconds,
    signal => context.host.ciSupervisor().resolve(pr.pr, signal, pr.until),
    identity => {
      // The same PR may have registered while this lookup was in flight under another spelling.
      const current = identicalWait(context.store.getRun(context.runId)?.waits ?? [], pr, turnId);
      if (current && !WAIT_KINDS.process.is(current)) return context.repeat(current, pr.timeout_seconds);
      if (!context.hasRoom(context.store.getRun(context.runId) ?? {})) context.refuse('capacity');
      return context.open(prWaitEntry(identity, pr, context.via, context.generation, turnId, Date.now()));
    },
  );
}

export const prWaitKind: WaitKindRegistration = {
  ...PR_WAIT_ROW,
  kind: 'pr',
  inputs: builtInWaitInputs('pr', prInputHelp),
  lifecycle: ciWatch,
  prLifecycle: {
    createSupervisor: progress => new CiWatcherSupervisor({ progress }),
    branchPushed: recordBranchPushed,
    mergeInFlight: findMergeInFlightStandingWatch,
    requiredTriggers: PENDING_FINISH_REQUIRED_TRIGGERS,
    upgradeTriggers: upgradedPendingFinishWakeOn,
    guidance,
  },
  registerRequest: (request, context) => registerPrWait(request as PrRequest, context),
};
