import { productEnv } from '../core/product-env.ts';
/**
 * The record write rules (ADR 0056, Decision 4 of .ai/specs/2026-11-03-run-store-owns-exits.md):
 * one ordered list, `RECORD_WRITE_RULES`, that every write path runs with its path as input.
 * Each rule names the paths it runs on (`on`). A rule that runs on only one of the two update
 * saves, or that the two saves apply differently, names that difference (`difference`), so a rule
 * one path skips is visible in the list: four fixes found such a skip after the rules left the
 * store (hearsay-tools/cezarion#2377 to hearsay-tools/cezarion#2382).
 *
 * RunPersistence calls stageChange after every rule because it needs both the final facts and
 * the record from before the write (commitIndex and touch).
 *
 * The paths:
 * - `commit`: every store commit (`commitIndex`), on the staged records before they persist;
 * - `durableUpdate`: an update that commits at once, on a staged copy; its commit then runs `commit`;
 * - `debouncedUpdate`: an update the next save writes, on the held record;
 * - `loaded`: a record the store loads;
 * - `conversation`: a conversation ledger and the input it delivers;
 * - `pullRequests`: the PRs a run accumulates (updates, marker declarations, PR discovery, events);
 * - `archiveFields`: the fields an archive or restore sets (`stageArchive`, updates, bulk archive);
 * - `stepUpdate`: a step patch.
 *
 * Redaction: the store's `redact` owns the `HSQ_REDACT_SECRETS=0` opt-out, which skips host
 * secrets only, so every redaction rule scrubs session secrets (hearsay-tools/cezarion#2325).
 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { delegationStateSchema } from '@open-mercato/cezar-contract/delegation';
import { waitsForReply } from '@open-mercato/cezar-contract/attention';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { CARD_ATTACHMENT_LIMITS, type CardAttachment } from '@open-mercato/cezar-contract/card-attachments';
import { CARD_CONTEXT_MAX, CARD_OUTCOME_SUMMARY_MAX, CARD_TITLE_MAX, isOpenCardPhase } from '@open-mercato/cezar-contract/cards';
import { TASK_REPORT_LIMITS, type TaskReport } from '@open-mercato/cezar-contract/task-report';
import { runPullRequestSchema } from '@open-mercato/cezar-contract/runs';
import { isUsageLimitHold } from '@open-mercato/cezar-contract/usage-limit-hold';
import type { AgentInput, ConversationState, DelegationState, RunPullRequest } from '@open-mercato/cezar-contract';
import { redactMcpTokenPattern, redactSecrets } from '../core/secret-redaction.ts';
import { ConversationIdInUseError } from './conversation-identity.ts';
import { mergePullRequests, repositoryWebRoots } from './pull-requests.ts';
import { closeCards, stripDeliveryPending, type CardExit } from './card-exits.ts';
import { applyExit, type RunExitId } from './run-exits.ts';
import {
  applyReference, disownPendingIssueNumber, ISSUE_URL_RE, PR_URL_RE, refUrlNumber, rescopeRun, resolveIssueCandidate, resolvePrCandidate,
  seedIssueNumber, trackReferencedIssues, trackReferencedPrs, withdrawSeededIssueNumber,
} from './run-references.ts';
import type { RepoHandle, RunRecord, StepState } from './store.ts';

/** The fields an update writes: a run exit's write may carry the steps it settled (`applyExit`). */
export type RecordPatch = Partial<Omit<RunRecord, 'id' | 'steps'>> & { steps?: StepState[] };
type StepPatch = Partial<Omit<StepState, 'id'>>;

export const WRITE_PATHS = ['commit', 'durableUpdate', 'debouncedUpdate', 'loaded', 'conversation', 'pullRequests', 'archiveFields', 'stepUpdate'] as const;
export type WritePath = (typeof WRITE_PATHS)[number];

/** What a commit reads from the store: the records it holds and the family archive it stages. */
interface CommitHooks {
  /** Loads a run the store does not hold, which moves the revision its commit is checked against. */
  peek(id: string): RunRecord | undefined;
  /** The record in memory only, never a load, so a write by another process still refuses the commit. */
  held(id: string): RunRecord | undefined;
  completionArchiveBlocker(run: RunRecord): string | undefined;
  stageArchive(staged: Map<string, RunRecord | null>, run: RunRecord, archived: boolean): void;
}

/** What an update reads from the store: its secrets, its repository, the run's transcript and the
 *  debounced save. */
interface UpdateHooks {
  redact(text: string): string;
  repoHandle?: RepoHandle | null | undefined;
  /** The same, with the names no forge confirmed (`RunRepoScopeTopic.referenceScope`). */
  referenceScope?: RepoHandle | null | undefined;
  /** Restore the run's plain transcript. */
  restore(): void;
  /** The debounced archive: the transcript form, the archive fields, then the save. */
  archive(run: RunRecord, archived: boolean): unknown;
  /** The debounced save. */
  touch(run: RunRecord): void;
}

/** The id of a new archive, and the root's earlier one it replaces when the root is archived again. */
export interface ArchiveReceiptIds { id: string; replaces?: string | undefined }

type ConversationDelivery = { recipientRunId: string; input: AgentInput; recipientDelegation?: DelegationState };

/** One write in progress, per path. A rule changes the fields its path stages. */
interface Writes {
  commit: { path: 'commit'; staged: Map<string, RunRecord | null>; hooks: CommitHooks };
  durableUpdate: UpdateWrite;
  debouncedUpdate: UpdateWrite;
  loaded: { path: 'loaded'; run: RunRecord };
  conversation: {
    path: 'conversation'; staged: Map<string, RunRecord>; root: RunRecord; state: ConversationState;
    delivery: ConversationDelivery | undefined; recipient?: RunRecord; input?: AgentInput;
    peek(id: string): RunRecord | undefined; redact(text: string): string;
  };
  pullRequests: { path: 'pullRequests'; run: RunRecord; entries: readonly RunPullRequest[]; handle: RepoHandle | null | undefined; changed: boolean };
  archiveFields: { path: 'archiveFields'; run: RunRecord; archived: boolean; now: string; receipt: ArchiveReceiptIds; exit?: RunExitId };
  stepUpdate: { path: 'stepUpdate'; patch: StepPatch; redact(text: string): string };
}
/** An update: `run` is the held record, and on a durable save the staged copy from `assign` on.
 *  `archived` is the archive flag `restore` takes off the patch. `exit` is the run exit the write
 *  applies, if any: the caller's, or `withdraw-hold` when the durable archive withdraws a hold. */
type UpdateWrite = { path: 'durableUpdate' | 'debouncedUpdate'; run: RunRecord; patch: RecordPatch; archived: boolean | undefined; hooks: UpdateHooks; exit?: RunExitId | undefined };

type RecordWriteRule = {
  id: string;
  on: readonly WritePath[];
  /** Why the rule runs on one update save only, or differs between them. */
  difference?: string;
  apply(write: Writes[WritePath]): void;
};

function rule<P extends WritePath>(id: string, on: readonly P[], apply: (write: Writes[P]) => void, difference?: string): RecordWriteRule {
  return { id, on, ...(difference ? { difference } : {}), apply: write => apply(write as Writes[P]) };
}

const UPDATES = ['durableUpdate', 'debouncedUpdate'] as const;
const hasOwn = (patch: object, key: string) => Object.prototype.hasOwnProperty.call(patch, key);

/** The rules, in the order every path runs them. */
export const RECORD_WRITE_RULES: readonly RecordWriteRule[] = [
  // The row that creates a run sets its policy for good (ADR 0090).
  rule('execution-policy', UPDATES, ({ patch }) => { if (hasOwn(patch, 'executionPolicy')) throw new Error('The execution policy of a task cannot change.'); }),
  // A patched issue number is its writer's, no longer the number reference resolution seeded.
  rule('issue-seed', UPDATES, ({ run, patch }) => {
    if (!hasOwn(patch, 'issueNumber')) return;
    delete run.referencedIssueNumberSeeded;
    disownPendingIssueNumber(run);
  }),
  rule('pull-requests', UPDATES, ({ run, patch, hooks }) => {
    if (patch.pullRequestUrl === undefined) return;
    stagePullRequests(run, [run.pullRequestUrl, patch.pullRequestUrl].flatMap((url) => {
      const number = refUrlNumber(url);
      if (number === undefined) return [];
      const parsed = runPullRequestSchema.safeParse({ number, url, source: 'created' });
      return parsed.success ? [parsed.data] : [];
    }), hooks.repoHandle);
  }),
  // Takes the archive flag off the patch. Restores before the patch is written, so a throw leaves
  // status and archived unchanged (hearsay-tools/cezarion#818 S3). Waits are not cleared on an
  // update: RunManager cancels them when a run ends (spec 2026-10-17-unified-waits).
  rule('restore', UPDATES, (write) => {
    if (!hasOwn(write.patch, 'archived')) return;
    const { archived, archivedAt: _archivedAt, ...patch } = write.patch;
    write.patch = patch;
    write.archived = Boolean(archived);
    if (!write.archived) write.hooks.restore();
  }),
  rule('redact-patch', UPDATES, (write) => { write.patch = redactPatch(write.patch, write.hooks.redact); }),
  // A plain reply wait starts at the write that enters it and ends at the write that leaves it. Only
  // the entry dates it, so a later write never dates a wait an older version opened (hearsay-tools/squawk#5912).
  rule('reply-since', ['commit', 'debouncedUpdate'], (write) => {
    if (write.path !== 'commit') {
      const replySince = replyStart(write.run, { ...write.run, ...write.patch });
      if (replySince !== write.run.replySince) write.patch = { ...write.patch, replySince };
      return;
    }
    for (const [id, run] of [...write.staged]) {
      const replySince = run ? replyStart(write.hooks.held(id), run) : undefined;
      if (run && replySince !== run.replySince) write.staged.set(id, { ...run, replySince });
    }
  }, 'It compares the record before and after the write. The debounced save changes the held record in assign, so it runs before that; the durable save takes it in its commit, on a copy.'),
  rule('assign', UPDATES, (write) => {
    if (write.path === 'durableUpdate') write.run = { ...write.run, ...write.patch };
    else Object.assign(write.run, write.patch);
  }, 'The durable save writes a staged copy, which its commit persists before it replaces the held record; the debounced save writes the held record. The rules before it change the held record on both.'),
  rule('retire-completion-action', ['debouncedUpdate'], ({ run }) => {
    if (run.completionAction && completionActionRetired(run)) run.completionAction = undefined;
  }, 'The durable save retires an action in its commit (completion-actions), so every path stores one action state per run state (hearsay-tools/cezarion#2324).'),
  // A resume time is the appointment of a `waiting` run (hearsay-tools/cezarion#1236,
  // hearsay-tools/cezarion#1496), so a run coming back to life or settling retires it. Open waits
  // survive at every status: recovery owns their cancellation. `autoResumeAttempts` stays, since
  // `MAX_AUTO_RESUMES` counts attempts across resumes.
  rule('stale-resume', ['commit', 'debouncedUpdate', 'loaded'], (write) => {
    if (write.path !== 'commit') {
      if (isStaleResume(write.run)) write.run.autoResumeAt = undefined;
      return;
    }
    // A copy, set to `undefined` and never deleted: a caller may stage the held record itself.
    for (const [id, run] of [...write.staged]) if (run && isStaleResume(run)) write.staged.set(id, { ...run, autoResumeAt: undefined });
  }, 'The durable save takes it in its commit. A commit stages a copy; the debounced save and a load change the held record.'),
  // A permission wait starts at the write that raises its flag and ends at the write that lowers it,
  // so a second request while one is open keeps the first start (hearsay-tools/squawk#5912).
  rule('permission-since', ['commit', 'debouncedUpdate'], (write) => {
    if (write.path !== 'commit') {
      if (isStalePermissionSince(write.run)) write.run.permissionSince = permissionStart(write.run);
      return;
    }
    for (const [id, run] of [...write.staged]) {
      if (run && isStalePermissionSince(run)) write.staged.set(id, { ...run, permissionSince: permissionStart(run) });
    }
  }, 'The durable save takes it in its commit, on a copy. A load keeps what the record says: the start of a wait an older version opened is unknown.'),
  rule('completion-actions', ['commit'], prepareCompletionActions,
    'Only a commit creates an action, because the action and its archive must be durable: updateRun routes an opted-in Done and option changes to a commit (hearsay-tools/cezarion#2324). The debounced save only retires one (retire-completion-action).'),
  // Both update saves resolve an edited task alike (hearsay-tools/cezarion#2323).
  rule('task-references', UPDATES, ({ run, patch, hooks }) => { if (patch.task !== undefined) resolveEditedTaskRefs(run, hooks.referenceScope); }),
  rule('archive-fields', ['durableUpdate'], (write) => {
    if (write.archived !== undefined) write.exit = stageArchiveFields(write.run, write.archived, new Date().toISOString()) ?? write.exit;
  }, 'The durable save sets the archive fields on its copy, and its commit queues the transcript compression. The debounced save archives through archive-or-touch.'),
  rule('archive-or-touch', ['debouncedUpdate'], ({ run, archived, hooks }) => {
    if (archived !== undefined) hooks.archive(run, archived);
    else hooks.touch(run);
  }, 'The debounced save archives the held record with its transcript form, then saves it; without an archive flag it only saves. The durable save archives through archive-fields and saves in its commit.'),
  rule('merge-pull-requests', ['pullRequests'], (write) => {
    const next = mergePullRequests(write.run.pullRequests, write.entries, write.handle ? repositoryWebRoots(write.handle) : undefined);
    if (isDeepStrictEqual(next, write.run.pullRequests)) return;
    write.run.pullRequests = next;
    write.changed = true;
  }),
  // Before the fields it reads change. A worker filed before its parent keeps its own receipt, so
  // the Undo of the parent leaves it archived.
  rule('archive-receipt', ['archiveFields'], ({ run, archived, receipt }) => {
    const filed = run.archived ? run.archiveReceipt : undefined;
    if (!archived) run.archiveReceipt = undefined;
    else if (!run.archived || filed?.id === receipt.replaces) {
      run.archiveReceipt = { id: receipt.id, ...(run.pinned || filed?.pinned ? { pinned: true as const } : {}) };
    }
  }),
  rule('archive-time', ['archiveFields'], ({ run, archived, now }) => {
    run.archived = archived;
    run.archivedAt = archived ? now : undefined;
    if (!archived) run.manualUnarchivedAt = now;
  }),
  rule('withdraw-hold', ['archiveFields'], (write) => { if (write.archived && withdrawHold(write.run)) write.exit = 'withdraw-hold'; }),
  rule('clear-pin', ['archiveFields'], ({ run, archived }) => { if (archived) clearPin(run); }),
  rule('clear-cards', ['archiveFields'], ({ run, archived, now }) => { if (archived) clearArchivedCards(run, now); }),
  // The ledger is staged before its recipient input, also when both are the same run.
  rule('redact-messages', ['conversation'], (write) => {
    write.state = { ...write.state, messages: write.state.messages.map(message => ({ ...message, text: write.redact(message.text) })) };
  }),
  rule('parse-delegation', ['conversation'], ({ staged, root, state }) => {
    staged.set(root.id, { ...root, delegation: delegationStateSchema.parse({ ...root.delegation, conversation: state }) });
  }),
  // The staged queue can differ from the stored one: a continuation patch may set it.
  rule('find-recipient', ['conversation'], (write) => {
    if (!write.delivery) return;
    const recipient = write.staged.get(write.delivery.recipientRunId) ?? write.peek(write.delivery.recipientRunId);
    if (!recipient) throw new Error('missing conversation recipient');
    const id = write.delivery.input.id;
    if (recipient.agentInputs?.some(queued => queued.id === id)) throw new ConversationIdInUseError();
    write.recipient = recipient;
  }),
  rule('redact-input', ['conversation'], (write) => {
    if (write.delivery) write.input = { ...write.delivery.input, text: write.redact(write.delivery.input.text) };
  }),
  rule('parse-input', ['conversation'], (write) => { if (write.input) write.input = agentInputSchema.parse(write.input); }),
  // The input appends to the recipient's staged queue, so a worker continuation keeps a patched agentInputs.
  rule('append-input', ['conversation'], ({ staged, delivery, recipient, input }) => {
    if (!delivery || !recipient || !input) return;
    const delegation = !recipient.delegation && delivery.recipientDelegation ? { delegation: delegationStateSchema.parse(delivery.recipientDelegation) } : {};
    staged.set(recipient.id, { ...recipient, ...delegation, agentInputs: [...(recipient.agentInputs ?? []), input] });
  }),
  // `StepState.error` is the step-level counterpart of the run's `error`: `run.ts` feeds the same
  // message to both (open-mercato/cezar#456 review).
  rule('redact-step-error', ['stepUpdate'], (write) => {
    if (typeof write.patch.error === 'string') write.patch = { ...write.patch, error: write.redact(write.patch.error) };
  }),
];

function runRules<P extends WritePath>(write: Writes[P]): Writes[P] {
  for (const each of RECORD_WRITE_RULES) if (each.on.includes(write.path)) each.apply(write);
  return write;
}

/** The rules `path` runs, in order. */
export function writePathRules(path: WritePath): string[] {
  return RECORD_WRITE_RULES.filter(each => each.on.includes(path)).map(each => each.id);
}

export function stageCommit(input: ReadonlyMap<string, RunRecord | null>, hooks: CommitHooks): Map<string, RunRecord | null> {
  return runRules<'commit'>({ path: 'commit', staged: new Map(input), hooks }).staged;
}

export function stageLoaded(run: RunRecord): void {
  runRules<'loaded'>({ path: 'loaded', run });
}

/** The staged record, and the exit it applied: `exit`, or `withdraw-hold` (UpdateWrite). */
export function stageDurableUpdate(run: RunRecord, patch: RecordPatch, hooks: UpdateHooks, exit?: RunExitId): { run: RunRecord; exit: RunExitId | undefined } {
  const write = runRules<'durableUpdate'>({ path: 'durableUpdate', run, patch, archived: undefined, hooks, exit });
  return { run: write.run, exit: write.exit };
}

export function stageDebouncedUpdate(run: RunRecord, patch: RecordPatch, hooks: UpdateHooks): void {
  runRules<'debouncedUpdate'>({ path: 'debouncedUpdate', run, patch, archived: undefined, hooks });
}

export function stageStepUpdate(patch: StepPatch, redact: (text: string) => string): StepPatch {
  return runRules<'stepUpdate'>({ path: 'stepUpdate', patch, redact }).patch;
}

/** The run totals its steps add up to after a step update: tokens, the directional token split
 *  once every started agent step reported both sides, and the cost. */
export function stepTotals(steps: readonly StepState[]): Pick<RunRecord, 'tokensUsed' | 'inputTokens' | 'outputTokens' | 'costUsd'> {
  const startedAgentSteps = steps.filter((candidate) => candidate.kind === 'agent' && candidate.iterations > 0);
  const directionalComplete =
    startedAgentSteps.length > 0 &&
    startedAgentSteps.every(
      (candidate) =>
        candidate.usageInvocationsStarted !== undefined &&
        candidate.usageInvocationsObserved !== undefined &&
        candidate.usageInvocationsObserved > 0 &&
        candidate.usageInvocationsStarted === candidate.usageInvocationsObserved &&
        candidate.usageTurnsStarted !== undefined &&
        candidate.usageTurnsRecorded !== undefined &&
        candidate.usageTurnsStarted > 0 &&
        candidate.usageTurnsStarted === candidate.usageTurnsRecorded &&
        candidate.inputTokens !== undefined &&
        candidate.outputTokens !== undefined,
    );
  const cost = steps.reduce((sum, s) => sum + (s.costUsd ?? 0), 0);
  return {
    tokensUsed: steps.reduce((sum, s) => sum + s.tokensUsed, 0),
    inputTokens: directionalComplete ? startedAgentSteps.reduce((sum, candidate) => sum + (candidate.inputTokens ?? 0), 0) : undefined,
    outputTokens: directionalComplete ? startedAgentSteps.reduce((sum, candidate) => sum + (candidate.outputTokens ?? 0), 0) : undefined,
    costUsd: steps.some((step) => step.costUsd !== undefined) ? cost : undefined,
  };
}

export function stageConversation(staged: Map<string, RunRecord>, root: RunRecord, state: ConversationState,
  delivery: ConversationDelivery | undefined, peek: (id: string) => RunRecord | undefined, redact: (text: string) => string): void {
  runRules<'conversation'>({ path: 'conversation', staged, root, state, delivery, peek, redact });
}

export function stagePullRequests(run: RunRecord, entries: readonly RunPullRequest[], handle?: RepoHandle | null): boolean {
  return runRules<'pullRequests'>({ path: 'pullRequests', run, entries, handle, changed: false }).changed;
}

/** The exit the archive applied: `withdraw-hold` when it withdrew a usage-limit hold. */
export function stageArchiveFields(run: RunRecord, archived: boolean, now: string,
  receipt: ArchiveReceiptIds = { id: randomUUID(), replaces: run.archiveReceipt?.id }): RunExitId | undefined {
  return runRules<'archiveFields'>({ path: 'archiveFields', run, archived, now, receipt }).exit;
}

/** The one stale-resume rule, on every write path (hearsay-tools/cezarion#2322): a resume time is
 *  the appointment of a `waiting` run, so any time that is not a usage-limit hold is stale. */
function isStaleResume(run: RunRecord): boolean {
  return run.autoResumeAt !== undefined && !isUsageLimitHold(run);
}

/** `permissionSince` and the pending flag must be both there or both absent. */
function isStalePermissionSince(run: RunRecord): boolean {
  return Boolean(run.hasPendingPermission) !== (run.permissionSince !== undefined);
}

function permissionStart(run: RunRecord): string | undefined {
  return run.hasPendingPermission ? new Date().toISOString() : undefined;
}

/** The start of the plain reply wait of `next`, or `undefined` when it is in none or its start is unknown. */
function replyStart(previous: RunRecord | undefined, next: RunRecord): string | undefined {
  if (!waitsForReply(next)) return undefined;
  return previous && !waitsForReply(previous) ? new Date().toISOString() : next.replySince;
}

export function redactText(text: string, sessionSecrets: readonly string[], hostSecrets: () => readonly string[]): string {
  const safe = sessionSecrets.length ? redactSecrets(text, sessionSecrets) : redactMcpTokenPattern(text);
  if (productEnv('REDACT_SECRETS') === '0') return safe;
  return redactSecrets(safe, hostSecrets());
}

/** Iterates the records the commit staged before it: an archive this rule stages adds the family. */
function prepareCompletionActions(write: Writes['commit']): void {
  const { staged, hooks } = write;
  for (const [id, candidate] of [...staged]) {
    if (!candidate) continue;
    const eligible = candidate.status === 'done' && !candidate.archived && (candidate.archiveWhenDone || candidate.autoMergePr);
    const previous = eligible ? hooks.peek(id) : undefined;
    let next = candidate;
    const changed = eligible && (
      previous?.status !== 'done' ||
      Boolean(previous.archiveWhenDone) !== Boolean(candidate.archiveWhenDone) ||
      Boolean(previous.autoMergePr) !== Boolean(candidate.autoMergePr));
    if (changed) {
      next = { ...candidate, completionAction: { id: randomUUID(), phase: 'pending' } };
      staged.set(id, next);
      if (next.archiveWhenDone && !next.autoMergePr) {
        const blocker = hooks.completionArchiveBlocker(next);
        next.completionAction = { ...next.completionAction!, phase: blocker ? 'blocked' : 'complete', ...(blocker ? { message: blocker } : {}) };
        if (!blocker) hooks.stageArchive(staged, next, true);
      }
    } else if (candidate.completionAction && completionActionRetired(candidate)) {
      staged.set(id, { ...candidate, completionAction: undefined });
    }
  }
}

/** An action has meaning only on a Done run with a completion option on. */
function completionActionRetired(run: RunRecord): boolean {
  return run.status !== 'done' || (!run.archiveWhenDone && !run.autoMergePr);
}

/** Prompt edits can both revoke and restore a reference. Resolve the retained working sets
 *  before notifying readers, using the same ambiguity, marker and repository rules as events. */
function resolveEditedTaskRefs(run: RunRecord, handle: RepoHandle | null | undefined): void {
  // An edited prompt is trusted evidence, just like the initial prompt. Collect its new
  // URLs without discarding earlier evidence before applying the usual resolution rules.
  if (PR_URL_RE.test(run.task)) trackReferencedPrs(run, run.task, handle);
  if (ISSUE_URL_RE.test(run.task)) trackReferencedIssues(run, run.task, handle);
  if (run.referencedPrCandidates !== undefined) applyReference(run, 'pr', resolvePrCandidate(run), handle);
  if (run.referencedIssueCandidates !== undefined) {
    applyReference(run, 'issue', resolveIssueCandidate(run), handle);
    const number = refUrlNumber(run.referencedIssueUrl);
    if (run.referencedIssueNumberSeeded) {
      // We may change only the number this janitor owns, including clearing an ambiguous one.
      if (number === undefined) withdrawSeededIssueNumber(run);
      else run.issueNumber = number;
    } else if (ISSUE_URL_RE.test(run.task)) {
      // A new seed still needs trusted prompt evidence; retained tool output alone is insufficient.
      seedIssueNumber(run);
    }
  }
  // Legacy records may carry a URL without a candidate array. Preserve that evidence when
  // allowed, while still revoking a foreign URL the edited prompt no longer corroborates.
  rescopeRun(run, handle);
}

function redactCardValue(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactCardValue(item, redact));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactCardValue(item, redact)]));
  }
  return value;
}

/** An attachment's text without its secrets, each value cut to its limit: a mask can be longer than
 *  the secret it replaces. An artifact ref holds only validated ids, so it stays as it is. */
export function redactCardAttachment(attachment: CardAttachment, redact: (text: string) => string): CardAttachment {
  const L = CARD_ATTACHMENT_LIMITS;
  const cut = (text: string, max: number) => redact(text).slice(0, max);
  switch (attachment.type) {
    case 'image': return { ...attachment, alt: cut(attachment.alt, L.label) };
    case 'artifact': return { ...attachment, label: cut(attachment.label, L.label) };
    case 'markdown': return { ...attachment, text: cut(attachment.text, L.markdownBytes) };
    case 'checklist': return { ...attachment, items: attachment.items.map(item => ({ ...item, text: cut(item.text, L.checklistText) })) };
    case 'table': return {
      ...attachment,
      columns: attachment.columns.map(cell => cut(cell, L.cell)),
      rows: attachment.rows.map(row => row.map(cell => cut(cell, L.cell))),
    };
  }
}

/** The report's text without its secrets, each field cut to its limit: a mask can be longer than
 *  the secret it replaces. Trimmed as the schema trims, so a stored report reads back unchanged. */
export function redactTaskReport<T extends TaskReport>(report: T, redact: (text: string) => string): T {
  const cut = (max: number) => (text: string) => redact(text).slice(0, max).trim();
  const line = cut(TASK_REPORT_LIMITS.line);
  return {
    ...report,
    headline: cut(TASK_REPORT_LIMITS.headline)(report.headline),
    ...(report.state !== undefined ? { state: cut(TASK_REPORT_LIMITS.state)(report.state) } : {}),
    ...(report.done ? { done: report.done.map(line) } : {}),
    ...(report.next ? { next: report.next.map(line) } : {}),
    ...(report.decisions ? { decisions: report.decisions.map(({ what, why }) => ({ what: line(what), why: line(why) })) } : {}),
    ...(report.risks ? { risks: report.risks.map(line) } : {}),
    ...(report.evidence ? { evidence: report.evidence.map(({ label, href }) => ({ label: line(label), href: cut(TASK_REPORT_LIMITS.href)(href) })) } : {}),
  };
}

/**
 * Scrub the free-text fields of a record patch (open-mercato/cezar#427 review). Redacting only
 * events left a hole: `titleSummary` is derived from the RAW first agent turn
 * and `error` from raw process output, so a token the agent echoed was
 * `[REDACTED]` in the NDJSON yet verbatim in `runs.json` — the file the "no
 * secrets in state files" rule names explicitly. These three are the only
 * patch fields carrying agent/process text; the rest are ids, enums, counters
 * and URLs, and running the scrubber over them would only risk mangling them.
 *
 * `StepState.error` is the step-level counterpart, scrubbed by `redact-step-error`.
 */
export function redactPatch(
  patch: RecordPatch, redact: (text: string) => string,
): Partial<Omit<RunRecord, 'id' | 'steps'>> {
  const out = { ...patch };
  for (const field of ['title', 'titleSummary', 'error'] as const) {
    const value = out[field];
    if (typeof value === 'string') out[field] = redact(value);
  }
  // A patched input queue persists as written, so its text is scrubbed like a delivered input.
  if (out.agentInputs) out.agentInputs = out.agentInputs.map(input => ({ ...input, text: redact(input.text) }));
  if (out.report) out.report = redactTaskReport(out.report, redact);
  if (out.cards) {
    out.cards = out.cards.map(card => ({
      ...card,
      title: redact(card.title).slice(0, CARD_TITLE_MAX),
      ...(card.context !== undefined ? { context: redact(card.context).slice(0, CARD_CONTEXT_MAX) } : {}),
      ...(card.attachments !== undefined ? { attachments: card.attachments.map(attachment => redactCardAttachment(attachment, redact)) } : {}),
      ...(card.outcomeSummary !== undefined ? { outcomeSummary: redact(card.outcomeSummary).slice(0, CARD_OUTCOME_SUMMARY_MAX) } : {}),
      ...(card.effectiveTarget !== undefined ? { effectiveTarget: redactCardValue(card.effectiveTarget, redact) as Record<string, unknown> } : {}),
      payload: redactCardValue(card.payload, redact) as Record<string, unknown>,
      ...(card.submittedValues !== undefined ? { submittedValues: redactCardValue(card.submittedValues, redact) as Record<string, unknown> } : {}),
      ...(card.outcomeData !== undefined ? { outcomeData: redactCardValue(card.outcomeData, redact) as Record<string, unknown> } : {}),
    }));
  }
  return out;
}

/**
 * Archiving IS resigning from a task, so an archived run can never carry a pending usage-limit
 * resume (spec 2026-08-03-auto-resume-after-usage-limit). The rule lives in the archive fields
 * rather than in the archive route because the bulk "Archive finished" sweep never goes through
 * that route, and a user who archives fifty finished tasks has resigned from all fifty.
 *
 * The engine needs no telling: its timer re-reads the record before it fires and no sweep re-arms
 * an archived run, so a cleared field is the whole cancellation. True when it withdrew a hold.
 */
function withdrawHold(run: RunRecord): boolean {
  // A withdrawn appointment settles the run failed with its kept error (hearsay-tools/cezarion#1236),
  // the state a usage-limited run was in before it waited.
  const held = isUsageLimitHold(run);
  if (held) Object.assign(run, applyExit(run, 'withdraw-hold'));
  run.autoResumeAt = undefined;
  run.autoResumeAttempts = undefined;
  run.autoResumeReason = undefined;
  return held;
}

/**
 * Archiving is resigning from a task, so it retires the pin too (#935) — a pin on a task the
 * user has filed away is stale by definition, and the archived view collapses into one bucket
 * anyway, so a surviving pin would be invisible state waiting to surprise whoever unarchives.
 *
 * Here rather than in the pin route for the same reason `withdrawHold` is: the bulk "Archive
 * finished" sweep never goes through a route, and it has to obey the rule too.
 *
 * Deleted, not set to `false`: absent is what every reader treats as unpinned, and it is the
 * shape a Squawk that has never heard of pins already writes.
 */
export function clearPin(run: RunRecord): void {
  delete run.pinned;
  delete run.pinnedAt;
}

/** Manual archive silently clears open non-blocking cards and any pending card delivery (§6). */
function clearArchivedCards(run: RunRecord, now: string): void {
  if (!run.cards?.some((card) => card.deliveryPending !== undefined || (isOpenCardPhase(card.phase) && !card.blocking))) return;
  const exits = run.cards.filter((card) => !card.blocking).map((card): CardExit => ({ cardId: card.id, exit: 'archive' }));
  run.cards = closeCards({ cards: run.cards.map(stripDeliveryPending), waits: run.waits }, exits, now).cards;
}
