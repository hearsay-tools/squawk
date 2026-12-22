import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { groupArtifacts, type PublishedArtifact } from '@open-mercato/cezar-contract/artifacts';
import { isOpenCardPhase, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { isLiveStatus } from '@open-mercato/cezar-contract/run-predicates';
import { REPORT_FACT_UNKNOWN as UNKNOWN, type StoredTaskReport } from '@open-mercato/cezar-contract/task-report';
import type { RunPullRequest } from '@open-mercato/cezar-contract/runs';
import type { WaitDisplayRow } from '@open-mercato/cezar-contract/waits';
import type { ForgeProjectClient, ForgeRemote } from '../../core/forge-registry.ts';
import { historyWrittenAt } from '../../runs/history-file.ts';
import { sameRepository } from '../../runs/pull-requests.ts';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import { artifactDirectory, scanArtifactsForIndex } from '../../task-files/artifact-kind.ts';
import { briefTask } from './launch-read-resolver.ts';
import { pullRequestFact, pullRequestIdentity, type PullRequestFact } from './pull-request-facts.ts';
import { readBriefBranch, type BriefBranch } from './task-brief-branch.ts';
import { readBriefPullRequests, type BriefPullRequest, type BriefPullRequests } from './task-brief-pull-requests.ts';
import { readFact, UNAVAILABLE, workerFacts, type Fact } from './task-facts.ts';
import { displayRunTitle, projectWaitDisplay } from './wait-display.ts';
import { waitKindsSealed } from './wait-kind-registry.ts';

/** `.ai/specs/2026-12-22-task-brief.md` §3, the Bound column. */
export const BRIEF_LIMITS = { goalBytes: 4 * 1024, pullRequests: 5, workers: 10, commits: 20, artifacts: 10, notes: 20 } as const;
const STEP_NAME_BYTES = 200;
/** How long one source may hold a brief. */
const SOURCE_MS = 3_000;

export interface Listed<T> { shown: T[]; more: number }
/** `unreadable` artifacts are there but could not be read. */
export interface BriefArtifacts extends Listed<PublishedArtifact> { unreadable: number }
/** `seen` is every worker as it was read, for the comparison with the report. */
interface ReadWorkers extends BriefWorkers { seen: Array<{ id: string; label: string; status: RunRecord['status'] | typeof UNKNOWN }> }
export interface BriefNote { name: string; size: number; modifiedAt: string }
export interface BriefWorker { code: string; title: string; status: RunRecord['status']; headline?: string }
/** `unreadable` workers were started, but their saved records cannot be decoded. */
export interface BriefWorkers extends Listed<BriefWorker> { unreadable: number }

/** A task's report and what Squawk knows about the task, read at one moment. Nothing here is stored. */
export interface TaskBrief {
  id: string;
  projectId: string;
  code?: string;
  title: string;
  status: RunRecord['status'];
  report?: StoredTaskReport;
  /** What Squawk saw change since the report. */
  changes: string[];
  /** Squawk could not learn now whether something else changed since the report. */
  changesPartial?: true;
  finalNote?: string;
  goal: { text: string; cut: boolean; step?: string };
  pullRequests: Fact<Listed<BriefPullRequest>>;
  workers: Fact<BriefWorkers>;
  cards: Fact<SupervisorCard[]>;
  waits: Fact<{ rows: WaitDisplayRow[]; more: number; error?: string }>;
  branch: BriefBranch;
  artifacts: Fact<BriefArtifacts>;
  notes: Fact<Listed<BriefNote>>;
  time: { startedAt?: string; lastActivityAt: Fact<string>; tokens: number; costUsd?: number };
}

export interface TaskBriefSources {
  store: RunStore;
  projectId: string;
  repoRoot: string;
  /** The project's forge. A cached client answers with what it holds. */
  resolveForge: () => Promise<{ remote: ForgeRemote; client: ForgeProjectClient } | null>;
  sourceMs?: number;
  /** The same limit for each read of the forge, when a caller can wait less for it. */
  forgeMs?: number;
}

/** The first `max` UTF-8 bytes of `text`, cut between characters. */
export function clipBytes(text: string, max: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= max) return text;
  let end = max;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.toString('utf8', 0, end);
}

function listed<T>(newestFirst: readonly T[], max: number): Listed<T> {
  return { shown: newestFirst.slice(0, max), more: Math.max(0, newestFirst.length - max) };
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function goalOf(run: RunRecord): TaskBrief['goal'] {
  const task = briefTask(run);
  const text = clipBytes(task, BRIEF_LIMITS.goalBytes);
  const step = run.steps.find(one => one.id === run.currentStepId)?.name;
  return { text, cut: text !== task, ...(step === undefined ? {} : { step: clipBytes(step, STEP_NAME_BYTES) }) };
}

export function workerLabel(worker: Pick<RunRecord, 'id' | 'squawkCode'>): string {
  return worker.squawkCode === undefined ? worker.id : `@${worker.squawkCode}`;
}

function readWorkers(store: RunStore, run: RunRecord): ReadWorkers | undefined {
  const facts = workerFacts(store, run);
  if (facts === UNKNOWN) return undefined;
  const seen = facts.map(({ id, status }) => ({ id, status, label: workerLabel(store.getRun(id) ?? { id }) }));
  const newestFirst = facts.flatMap(({ id }) => store.getRun(id) ?? []).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const { shown, more } = listed(newestFirst, BRIEF_LIMITS.workers);
  const unreadable = facts.filter(({ id }) => store.isUnreadable(id)).length;
  return { seen, more, unreadable, shown: shown.map(worker => ({
    code: workerLabel(worker), title: displayRunTitle(worker), status: worker.status,
    ...(worker.report ? { headline: worker.report.headline } : {}),
  })) };
}

function readWaits(store: RunStore, run: RunRecord): Exclude<TaskBrief['waits'], typeof UNAVAILABLE> | undefined {
  if (!waitKindsSealed()) return undefined;
  const display = projectWaitDisplay(run, store);
  return { rows: display?.open ?? [], more: display?.openTruncated ?? 0, ...(display?.error === undefined ? {} : { error: display.error }) };
}

async function readArtifacts(dataDir: string, id: string): Promise<BriefArtifacts> {
  const scan = await scanArtifactsForIndex(artifactDirectory(dataDir, id), id);
  if (scan.state === 'indeterminate') throw scan.error;
  const { artifacts, indeterminate } = scan.state === 'missing' ? { artifacts: [], indeterminate: [] } : scan.value;
  return { ...listed(groupArtifacts(artifacts).map(group => group.latest), BRIEF_LIMITS.artifacts), unreadable: indeterminate.length };
}

/** The files of the task's notes folder, newest first. */
async function readNotes(dataDir: string, id: string): Promise<Listed<BriefNote>> {
  const directory = join(dataDir, 'runs', `${id}-notes`);
  let names: string[];
  try { names = await readdir(directory); } catch (error) {
    if (missing(error)) return { shown: [], more: 0 };
    throw error;
  }
  const files = await Promise.all(names.map(async name => ({ name, file: await lstat(join(directory, name)) })));
  const notes = files.filter(({ file }) => file.isFile()).map(({ name, file }) => ({ name, size: file.size, modifiedAt: file.mtime.toISOString() }));
  return listed(notes.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)), BRIEF_LIMITS.notes);
}

/** A settled run's end, else the last write to its transcript. */
function readLastActivity(dataDir: string, run: RunRecord): string {
  if (run.finishedAt !== undefined && !isLiveStatus(run.status)) return run.finishedAt;
  return historyWrittenAt(dataDir, run.id)?.toISOString() ?? run.finishedAt ?? run.startedAt ?? run.createdAt;
}

/** What one fact of the report shows. `partial`: the report knew the fact, and it could not be read now. */
interface Comparison { changes: string[]; partial: boolean }
const compared = (changes: string[], partial = false): Comparison => ({ changes, partial });

function branchChanges(before: string | undefined, branch: BriefBranch): Comparison {
  if (before === UNKNOWN) return compared([]);
  if (branch.kind === UNAVAILABLE) return compared([], true);
  if (branch.kind === 'deleted') return compared(before === undefined ? [] : ['The branch was deleted']);
  if (branch.kind !== 'present' || branch.head === before) return compared([]);
  return compared([before === undefined ? `The task got the branch ${branch.name}` : `The branch head moved from ${before.slice(0, 9)} to ${branch.head.slice(0, 9)}`]);
}

/** The report's fact of the same pull request; `ambiguous` when the number is there but its repository is not known. */
function reportedPullRequest(report: StoredTaskReport, entry: RunPullRequest, repository: ForgeRemote | undefined): PullRequestFact | 'ambiguous' | undefined {
  const own = pullRequestIdentity(entry, repository);
  const sameNumber = report.fingerprint.pullRequests.filter(one => one.number === entry.number);
  const identified = sameNumber.map(one => ({ one, identity: pullRequestIdentity(one, repository) }));
  return sameNumber.find(one => one.url === entry.url)
    ?? identified.find(({ identity }) => own && identity && sameRepository(own, identity))?.one
    ?? (identified.some(({ identity }) => !own || !identity) ? 'ambiguous' : undefined);
}

/** Only what was observed after the report can show a change; a merge is final whenever it was seen. */
function pullRequestChanges(report: StoredTaskReport, pullRequests: Fact<BriefPullRequests>): Comparison[] {
  if (pullRequests === UNAVAILABLE) return [compared([], true)];
  const reportedAt = Date.parse(report.updatedAt);
  return pullRequests.seen.map(({ entry, seen, answered }) => {
    const before = reportedPullRequest(report, entry, pullRequests.repository);
    if (before === 'ambiguous') return compared([], true);
    if (!before) return compared([`Pull request #${entry.number} was added`]);
    const later = seen.flatMap(one => one.at !== undefined && one.at > reportedAt ? [one] : one.state === 'merged' ? [{ state: one.state }] : []);
    const now = pullRequestFact(entry, later);
    const known = (a: string, b: string) => a !== UNKNOWN && b !== UNKNOWN && a !== b;
    const comparable = before.state !== 'merged' && (before.state !== UNKNOWN || before.headSha !== UNKNOWN);
    const nothingSeen = now.state === UNKNOWN && now.headSha === UNKNOWN;
    return compared([
      ...(known(before.state, now.state) ? [`Pull request #${entry.number} went from ${before.state} to ${now.state}`] : []),
      ...(known(before.headSha, now.headSha) ? [`Pull request #${entry.number} has a new head, ${now.headSha.slice(0, 9)}`] : []),
    ], comparable && !answered && nothingSeen);
  });
}

/** A deleted worker has no status either, and that is no failed read: only a record that does not decode is one. */
function workerChanges(report: StoredTaskReport, workers: Fact<ReadWorkers>, store: RunStore): Comparison[] {
  const before = report.fingerprint.workers;
  if (before === UNKNOWN) return [];
  if (workers === UNAVAILABLE) return [compared([], true)];
  const statuses = new Map(before.map(one => [one.id, one.status]));
  return workers.seen.map(({ id, label, status }) => {
    const was = statuses.get(id);
    if (was === undefined) return compared([`Worker ${label} was started`]);
    if (was === UNKNOWN) return compared([]);
    return status === UNKNOWN ? compared([], store.isUnreadable(id)) : compared(was === status ? [] : [`Worker ${label} went from ${was} to ${status}`]);
  });
}

/** Reads every source at once. One that fails or is late is `unavailable` and holds back no other. */
export async function readTaskBrief(sources: TaskBriefSources, run: RunRecord): Promise<TaskBrief> {
  const { store, projectId, repoRoot, sourceMs = SOURCE_MS, forgeMs = sourceMs } = sources;
  const dataDir = store.claims.sourceDataDir(run.id);
  const fact = async <T>(read: () => Promise<T | undefined> | T | undefined, ms = sourceMs): Promise<Fact<T>> =>
    await readFact(async () => read(), ms) ?? UNAVAILABLE;
  // The record can change while a slow source is read, so its own fields are taken first.
  const { report } = run;
  const finalNote = run.status === 'done' ? run.doneAccepted?.summary : undefined;
  const own = {
    id: run.id, projectId, ...(run.squawkCode === undefined ? {} : { code: run.squawkCode }), title: displayRunTitle(run), status: run.status,
    ...(report ? { report } : {}), ...(finalNote === undefined ? {} : { finalNote }), goal: goalOf(run),
  };
  const time = {
    ...(run.startedAt === undefined ? {} : { startedAt: run.startedAt }),
    tokens: run.tokensUsed, ...(run.costUsd === undefined ? {} : { costUsd: run.costUsd }),
  };
  const [branch, pullRequests, workers, cards, waits, artifacts, notes, lastActivityAt] = await Promise.all([
    readBriefBranch(repoRoot, run, { subjects: BRIEF_LIMITS.commits, ms: sourceMs }),
    // Three reads in a row, each with its own limit.
    fact(() => readBriefPullRequests(run, sources.resolveForge, { shown: BRIEF_LIMITS.pullRequests, ms: forgeMs }), forgeMs * 4),
    fact(() => readWorkers(store, run)),
    fact(() => (run.cards ?? []).filter(card => isOpenCardPhase(card.phase))),
    fact(() => readWaits(store, run)),
    fact(() => readArtifacts(dataDir, run.id)),
    fact(() => readNotes(dataDir, run.id)),
    fact(() => readLastActivity(dataDir, run)),
  ]);
  const comparisons = report
    ? [branchChanges(report.fingerprint.branchHead, branch), ...pullRequestChanges(report, pullRequests), ...workerChanges(report, workers, store)] : [];
  return {
    ...own,
    changes: comparisons.flatMap(one => one.changes),
    ...(comparisons.some(one => one.partial) ? { changesPartial: true as const } : {}),
    pullRequests: pullRequests === UNAVAILABLE ? UNAVAILABLE : { shown: pullRequests.shown, more: pullRequests.more },
    workers: workers === UNAVAILABLE ? UNAVAILABLE : { shown: workers.shown, more: workers.more, unreadable: workers.unreadable },
    cards, waits, branch, artifacts, notes,
    time: { ...time, lastActivityAt },
  };
}
