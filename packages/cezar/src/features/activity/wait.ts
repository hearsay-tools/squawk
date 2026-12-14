import type { ActivityPrProgress, ActivityWait, ConversationMessage, PrWaitEntry, RequestWaitEntry, TaskWaitEntry, Wait } from '@hearsay-tools/squawk/plugin/contract';
import { ACTIVITY_TEXT_MAX } from '@hearsay-tools/squawk/plugin/contract/activity';
import { isLiveStatus } from '@hearsay-tools/squawk/plugin/contract/run-predicates';
import { asksQuestion, computeWaitingOn, workerWaitTargets } from '@hearsay-tools/squawk/plugin/contract/waiting-on';
import { watchCountsFromSummary, watchSnapshotFields } from '../../ci-wait/progress.ts';
import type { RunRecord } from '../../runs/store.ts';
import { clampText } from '../../core/clamp-text.ts';

/** The check progress of an open PR wait, by wait id. The CI progress registry implements it. */
export interface CiProgressSource {
  read(waitId: string): ActivityPrProgress | undefined;
}

type OpenOf<K extends Wait['kind']> = Extract<Wait, { kind: K }>;
const openOf = <K extends Wait['kind']>(run: RunRecord, kind: K): OpenOf<K>[] =>
  (run.waits ?? []).filter((wait): wait is OpenOf<K> => wait.kind === kind && wait.phase === 'open');
const earliest = (values: readonly (string | undefined)[]): string | undefined =>
  values.filter((value): value is string => value !== undefined).sort((a, b) => Date.parse(a) - Date.parse(b))[0];

/**
 * A run's top wait, as `computeWaitingOn` names it, so the view and the Tasks list never disagree
 * on what a task waits for. `computeWaitingOn` aggregates worker, peer and subagent entries and
 * names none, so those kinds aggregate every open entry here too. `findMessage` reads the family's
 * ledger by message ID: the root's own, or a worker's parent's.
 */
export function activityWait(run: RunRecord, findMessage: (id: string) => ConversationMessage | undefined, ci: CiProgressSource): ActivityWait | undefined {
  if (!isLiveStatus(run.status)) return undefined;
  const waitingOn = computeWaitingOn(run);
  switch (waitingOn?.kind) {
    case undefined: return undefined;
    case 'human': return humanWait(run);
    case 'card': {
      const entries = openOf(run, 'card');
      return { kind: 'card', since: earliest(entries.map((entry) => entry.registeredAt))!, detail: { count: waitingOn.count } };
    }
    case 'usage-limit': return { kind: 'usage-limit', detail: { resumeAt: waitingOn.at } };
    case 'workers': return workersWait(
      [...openOf(run, 'task').filter((wait) => wait.relation === 'supervised'), ...openOf(run, 'request')],
      waitingOn.count,
      waitingOn.replies === true,
      findMessage,
    );
    case 'peers': {
      const entries = openOf(run, 'task').filter((wait) => wait.relation === 'peer');
      return { kind: 'peers', since: earliest(entries.map((entry) => entry.registeredAt))!, deadline: earliest(entries.map((entry) => entry.deadline))!,
        detail: { peerRunIds: [...new Set(entries.flatMap((entry) => entry.ids))] } };
    }
    case 'subagents': {
      const entries = openOf(run, 'subagent');
      return { kind: 'subagents', since: earliest(entries.map((entry) => entry.registeredAt))!, deadline: earliest(entries.map((entry) => entry.deadline))!,
        detail: { running: waitingOn.count } };
    }
    case 'pr': {
      const entry = openOf(run, 'pr').find((wait) => wait.id === waitingOn.waitId)!;
      return prWaitActivity(run, entry, waitingOn, ci);
    }
    case 'process': {
      const entry = openOf(run, 'process').find((wait) => wait.id === waitingOn.waitId)!;
      return { kind: 'process', since: entry.registeredAt, deadline: waitingOn.deadline,
        detail: { pid: waitingOn.pid, ...(waitingOn.note === undefined ? {} : { note: waitingOn.note }) } };
    }
    case 'plugin': {
      const entry = openOf(run, 'plugin').find((wait) => wait.id === waitingOn.waitId)!;
      return { kind: 'plugin', since: entry.registeredAt, deadline: waitingOn.deadline,
        detail: { pluginKind: waitingOn.pluginKind, summary: waitingOn.summary } };
    }
    case 'timer': {
      const entry = openOf(run, 'timer').find((wait) => wait.id === waitingOn.waitId)!;
      return { kind: 'timer', since: entry.registeredAt, deadline: entry.deadline,
        detail: { wakeAt: waitingOn.at, ...(waitingOn.note === undefined ? {} : { note: waitingOn.note }) } };
    }
  }
}

const WATCH_SNAPSHOT_KEYS = [
  'reviewDecision',
  'unresolvedThreads',
  'outdatedThreads',
  'answeredThreads',
  'isInMergeQueue',
  'autoMergeEnabled',
  'mergeStateStatus',
] as const;

function mergedWatchSnapshot(
  live: ActivityPrProgress | undefined,
  summary: PrWaitEntry['lastObservationSummary'],
): Partial<Pick<ActivityPrProgress, (typeof WATCH_SNAPSHOT_KEYS)[number]>> {
  const fallback = summary ? watchSnapshotFields(summary) : undefined;
  const out: Record<string, unknown> = {};
  for (const key of WATCH_SNAPSHOT_KEYS) {
    const value = live?.[key] ?? fallback?.[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function liveProgressForPrWait(entry: PrWaitEntry, ci: CiProgressSource): ActivityPrProgress | undefined {
  return entry.watchId ? (ci.read(entry.watchId) ?? ci.read(entry.id)) : ci.read(entry.id);
}

function prWaitChecksDetail(entry: PrWaitEntry, live: ActivityPrProgress | undefined): Partial<Pick<ActivityPrProgress, 'checks' | 'counts' | 'truncated'>> {
  const counts = live?.counts ?? (entry.lastObservationSummary?.checks ? watchCountsFromSummary(entry.lastObservationSummary.checks) : undefined);
  const checks = live && (!entry.watchId || live.checks.length > 0) ? live.checks : undefined;
  return {
    ...(checks !== undefined ? { checks } : {}),
    ...(counts !== undefined ? { counts } : {}),
    ...(live?.truncated ? { truncated: true as const } : {}),
  };
}

function isPendingFinishWatch(run: RunRecord, entry: PrWaitEntry): boolean {
  if (!run.pendingFinish) return false;
  return entry.watchId !== undefined && run.pendingFinish.watchId === entry.watchId;
}

/** Project a PR wait's Activity detail: standing watches merge stored `lastObservationSummary`
 *  with live `watchId`-keyed `CiProgressRegistry` progress (zero extra GitHub API calls). */
function prWaitActivity(
  run: RunRecord,
  entry: PrWaitEntry,
  waitingOn: Extract<ReturnType<typeof computeWaitingOn>, { kind: 'pr' }>,
  ci: CiProgressSource,
): Extract<ActivityWait, { kind: 'pr' }> {
  const live = liveProgressForPrWait(entry, ci);
  return {
    kind: 'pr',
    since: entry.registeredAt,
    deadline: waitingOn.deadline,
    detail: {
      number: waitingOn.prNumber,
      target: waitingOn.until,
      ...(entry.watchId ? { watchId: entry.watchId } : {}),
      ...(waitingOn.wakeOn?.length ? { wakeOn: [...waitingOn.wakeOn] } : {}),
      ...prWaitChecksDetail(entry, live),
      ...mergedWatchSnapshot(live, entry.lastObservationSummary),
      ...(isPendingFinishWatch(run, entry) ? { pendingFinish: true as const } : {}),
    },
  };
}

/** A question, or one of Squawk's own waits for the user: a plain turn end, a spent wake budget or
 *  the completion gate. */
function humanWait(run: RunRecord): ActivityWait {
  const entries = openOf(run, 'human');
  const question = entries.find((entry) => entry.questions?.length)?.questions?.[0]?.question;
  const vias = new Set(entries.map((entry) => entry.via));
  const reason = asksQuestion(run) ? 'question' : vias.has('budget') ? 'budget' : vias.has('completion') ? 'completion' : 'turn-end';
  const queuedMessages = (run.agentInputs ?? []).filter((input) => !input.deliveredAt).length;
  return {
    kind: 'human',
    since: earliest(entries.map((entry) => entry.registeredAt))!,
    detail: {
      ...(question === undefined ? {} : { question: clampText(question, ACTIVITY_TEXT_MAX) }),
      reason,
      ...(queuedMessages > 0 ? { queuedMessages } : {}),
    },
  };
}

/** Completion and reply waits: supervised `task` waits and `request` waits. `owed` is
 *  `computeWaitingOn`'s count; the bar counts the same targets, each worker or request once
 *  however many entries name it (hearsay-tools/cezarion#2588). A mode is shown only for one entry. */
function workersWait(entries: readonly (TaskWaitEntry | RequestWaitEntry)[], owed: number, replies: boolean, findMessage: (id: string) => ConversationMessage | undefined): ActivityWait {
  const total = new Set(entries.flatMap((entry) => workerWaitTargets(entry).map((target) => target.key))).size;
  const recipientRunIds = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== 'request') continue;
    const answered = new Set(entry.requestOutcomes.map((outcome) => outcome.requestId));
    for (const id of entry.requestIds) {
      const recipient = findMessage(id)?.recipientRunId;
      if (!answered.has(id) && recipient !== undefined) recipientRunIds.add(recipient);
    }
  }
  const mode = entries.length === 1 ? entries[0]!.mode : undefined;
  const deadline = earliest(entries.map((entry) => entry.deadline));
  return {
    kind: 'workers',
    since: earliest(entries.map((entry) => entry.registeredAt))!,
    ...(deadline === undefined ? {} : { deadline }),
    detail: { owed, total, settled: total - owed, ...(replies ? { replies: true as const } : {}), ...(mode === undefined ? {} : { mode }), recipientRunIds: [...recipientRunIds] },
  };
}
