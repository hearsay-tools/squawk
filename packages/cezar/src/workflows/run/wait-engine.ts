import type { CiProgressRegistry } from '../../ci-wait/progress.ts';
import { isPrWait } from '../../runs/wait-helpers.ts';
import { waitKindForWait, registeredWaitKinds, type WaitDisarmReason, type WaitFeatureServices, type WaitLifecycle, type WaitRowActionResult, type WaitWatchContext } from './wait-kind-registry.ts';
import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import type { PrWatchTrigger } from '@open-mercato/cezar-contract/ci-wait';
import type { WaitRowActionRequest } from '@open-mercato/cezar-contract/run-requests';
import type { Wait, WaitErrorCode, AskErrorCode, RequestWaitEntry, TaskWaitEntry } from '@open-mercato/cezar-contract/waits';
import { TIMER_SESSION_MAX_SECONDS } from '@open-mercato/cezar-contract/wait-limits';
import type { ActiveRun } from '../active-run.ts';
import type { RunModuleContext } from './types.ts';
import type { RunRecord } from '../../runs/store.ts';
import { recordedDirectory } from '../../runs/shared-hosts.ts';
import { familyOf } from './run-guards.ts';
import { assertWaitCapacity, WaitCapacityError } from '../../runs/wait-capacity.ts';
import { waitErrorMessage } from '../../ci-wait/errors.ts';
import { ProcessWaitSupervisor } from '../../process-wait/supervisor.ts';
import type { ExitFileRoots } from '../../process-wait/exit-file.ts';
import { AgentTempDirError, resolveAgentTmpDir } from '../../runs/agent-tmpdir.ts';
import { agentTmpDirEnabled } from '../../runs/agent-tmpdir-setting.ts';
import { chargesBudget, openWaits, waitInputId, waitResultText, settledWaitEntry, type WaitResult } from '../waits.ts';
import { WAIT_KINDS } from './wait-kinds.ts';
import { wakeBudgetSpent, wakeSourceOf } from './wake-budget.ts';
import { timerWakes } from './wake-ledger.ts';
import { registrationReceipt, type RegistrationIdentity } from './wait-registration.ts';
import { watchDeadline } from './wait-watches.ts';
import { openRowsOfWait } from './wait-display.ts';
import { squawkHumanWaitIds } from './human-waits.ts';

export function warnRegistrationRefused(code: WaitErrorCode | AskErrorCode): void {
  console.warn(`[hsq] wait registration refused: ${code}`);
}

const withNoteOf = (current: Wait, next: Wait): Wait =>
  current.note === undefined || next.note === current.note ? next : { ...next, note: current.note };

// Deadline timers stop through clearTimeout on waitTimers (disarm and dispose); this signal never fires.
const deadlineSignal = new AbortController().signal;
/** How often a timer over `TIMER_SESSION_MAX_SECONDS` compares its deadline with the wall clock. */
const DEADLINE_RECHECK_MS = 3_600_000;

/** What the engine asks the rest of the run manager (ADR 0053): wake admission, the run line,
 *  the family reconcile, human waits and the subagent session. Feature wait kinds add their own
 *  services through `WaitFeatureServices`. */
export interface WaitEngineHost extends WaitFeatureServices {
  active(id: string): ActiveRun | undefined;
  isActive(id: string): boolean;
  canProceedWithRun(id: string, run: RunRecord | undefined): run is RunRecord;
  reconcileWorkerWaits(family?: string): void;
  noticeParkedWorkers(id: string): void;
  /** The session that holds a subagent wait's children is live (hearsay-tools/cezarion#2431). */
  subagentSessionLive(id: string): boolean;
  /** Resolve a subagent wait whose session is gone `interrupted`, ending its running children in the transcript (hearsay-tools/cezarion#2431). */
  interruptSubagentWait(id: string, waitId: string): void;
  countAutomaticWakes(id: string): number;
  /** Cancel these waits at the wake cap, then repark the session or wait on the user without one. */
  wakeCapReached(id: string, waits: readonly Wait[], state: ActiveRun | undefined): void;
  queueWaitWake(id: string): void;
  retryWaitAdmission(id: string): void;
  isParked(id: string): boolean;
  parkOnWaits(id: string, state: ActiveRun): void;
  abortRegistrations(id: string): void;
  /** Forget the run's wake retries, wake delivery, queued wake and admission, in that order. */
  forgetWakes(id: string): void;
  /** Called after `succeed-merged` atomically completes a Pending Finish run without waking an agent turn. */
  onPendingFinishMerged?(id: string): void;
}

/** The steps a registration path chooses; the row decides the arm, the park guard and the entry returned. */
interface OpenOptions {
  /** Withdraw Squawk's human waits after the compare, before the commit. */
  withdraw: boolean;
  receipt?: RegistrationIdentity | undefined;
  onCommitFailure?: CommitFailure;
  /** Park when the run is at its turn boundary or parked. */
  park: boolean;
  /** Present: the caller already holds the result (undefined takes the row's default), so the
   *  wait arms nothing and resolves with it at once. */
  result?: WaitResult | undefined;
}
/** Absent: the commit error escapes as it is. `persistence`: the tool's coded `capacity` or
 *  `persistence` error. `log`: warn and refuse. `capacity`: a full list throws the path's own error. */
type CommitFailure = 'persistence' | { log: string } | { capacity: () => Error };
export type OpenResult<W extends Wait> = { status: 'opened'; wait: W } | { status: 'refused'; wait?: undefined };

/** `successor`: an open wait committed with the cancellation, in a slot it frees, and armed as
 *  `open` arms one. */
interface CancelWaitsOptions { onCommitFailure?: 'throw' | 'skip'; superseded?: true; log?: string; successor?: Wait }

export type WithdrawPrWatchResult =
  | { ok: true; watchId: string; clearedPendingFinish: boolean }
  | { ok: false; status: 404 | 409; code: string; error: string };

const ACTION_NOT_AVAILABLE: WaitRowActionResult = { ok: false, status: 409, code: 'action_not_available', error: 'This action is no longer available.' };

/** Executes the wait-kind rows behind the run facade: open, arm, resolve, re-arm, cancel and forget. */
export class WaitEngine {
  /** A resolution whose checkpoint failed, retried by wait id. */
  private readonly settleRetries = new Map<string, { runId: string; timer: NodeJS.Timeout }>();
  /** Each armed wait's watch, by wait id: the context its row's lifecycle reads, and the signal
   *  the engine aborts when it disarms the wait. */
  private readonly armedWatches = new Map<string, { context: WaitWatchContext; abort: AbortController; armed: boolean }>();
  private readonly workerResolveRetries = new Set<string>();
  /** One timer per wait with an armed deadline, keyed by wait id. */
  private readonly waitTimers = new Map<string, { runId: string; timer: NodeJS.Timeout }>();

  constructor(private readonly context: RunModuleContext, private readonly host: WaitEngineHost, private readonly maxAutoContinues: number,
    private readonly processSupervisor: Pick<ProcessWaitSupervisor, 'watch' | 'close'> = new ProcessWaitSupervisor(),
    private readonly progress?: () => CiProgressRegistry) {}

  /** Filter standing watch triggers to those supported by the forge serving `pr`. */
  supportedStandingTriggers(pr: string, triggers: readonly PrWatchTrigger[]): PrWatchTrigger[] {
    return this.host.ciSupervisor().supportedStandingTriggers?.(pr, triggers) ?? [...triggers];
  }

  /** Whether the run's open-wait list has room. Each caller keeps its own refusal shape. */
  hasRoom(run: Pick<RunRecord, 'waits'>): boolean {
    try { assertWaitCapacity(run); return true; }
    catch (error) {
      if (error instanceof WaitCapacityError) return false;
      throw error;
    }
  }

  /** Commit, arm and (at a boundary) park on a newly registered wait. A wait opened with the
   *  result its caller already holds arms nothing and resolves with it after the park. */
  open<W extends Wait>(runId: string, state: ActiveRun | undefined, wait: W, options: OpenOptions): OpenResult<W> {
    if (options.withdraw) {
      const ids = squawkHumanWaitIds(this.context.store.getRun(runId));
      if (ids.length) this.cancel(runId, ids, { onCommitFailure: 'skip', log: `[hsq] human wait checkpoint failed` });
    }
    if (!this.commitOpened(runId, wait, options.onCommitFailure, options.receipt)) return { status: 'refused' };
    const settled = 'result' in options;
    const hooks = this.startOpened(runId, wait, !settled);
    if (options.park) this.park(runId, state, wait, hooks);
    // The answer is the wait as opened, even when the result resolves it at once.
    const opened = this.openedEntry(runId, wait);
    if (settled) this.settleWait(runId, wait.id, options.result);
    return { status: 'opened', wait: opened };
  }

  /** Arm a committed new wait (unless `arm` is false) and run its row's post-open hook. */
  private startOpened(runId: string, wait: Wait, arm: boolean): WaitLifecycle | undefined {
    const hooks = waitKindForWait(wait)?.lifecycle;
    if (arm) this.armOpened(runId, wait, hooks);
    if (hooks?.postOpen && this.context.store.getRun(runId)?.waits?.some(entry => entry.id === wait.id && entry.phase === 'open')) {
      hooks.postOpen(this.watchContext(runId, wait));
    }
    return hooks;
  }

  /** A row's open hook replaces the arm a newly opened wait takes. */
  private armOpened(runId: string, wait: Wait, hooks: WaitLifecycle | undefined): void {
    if (hooks?.open) hooks.open(this.watchContext(runId, wait));
    else this.armWait(runId, wait);
  }

  /**
   * Commit a changed open wait, then arm it. A moved deadline (or explicit `restart`) disarms the
   * old one first; an unchanged one (or `restart: false` progress update) keeps what is armed.
   * False when the commit failed under a `log` policy: the saved wait and what is armed stay as they were.
   */
  refresh(
    runId: string,
    previous: Wait,
    next: Wait,
    onCommitFailure?: CommitFailure,
    receipt?: RegistrationIdentity,
    restart?: boolean,
  ): boolean {
    if (next !== previous && !this.commitOpened(runId, next, onCommitFailure, receipt)) return false;
    const deadline = (wait: Wait) => 'deadline' in wait ? wait.deadline : undefined;
    if (restart === false) {
      const armed = this.armedWatches.get(next.id);
      if (armed) armed.context.wait = next;
      return true;
    }
    if (restart === true || deadline(next) !== deadline(previous)) this.disarmWait(previous.id, 'refreshed');
    this.armWait(runId, next);
    return true;
  }

  private commitOpened(runId: string, wait: Wait, policy: CommitFailure | undefined, receipt?: RegistrationIdentity): boolean {
    try {
      if (receipt) this.context.store.commitWait(runId, wait, undefined, registrationReceipt(receipt, wait));
      else this.context.store.commitWait(runId, wait);
      return true;
    } catch (error) {
      if (typeof policy === 'object' && 'capacity' in policy) throw error instanceof WaitCapacityError ? policy.capacity() : error;
      if (typeof policy === 'object') {
        console.warn(`${policy.log}: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
      if (policy !== 'persistence') throw error;
      if (error instanceof WaitCapacityError) {
        warnRegistrationRefused('capacity');
        throw Object.assign(new Error(waitErrorMessage('capacity')), { code: 'capacity' });
      }
      throw Object.assign(new Error(waitErrorMessage('persistence')), { code: 'persistence' });
    }
  }

  /** A wait its open hook already settled is no longer listed, and parks nothing. */
  private park(runId: string, state: ActiveRun | undefined, wait: Wait, hooks: WaitLifecycle | undefined): void {
    if (!state) return;
    if (hooks?.parkOnlyWhileListed && !this.context.store.getRun(runId)?.waits?.some(entry => entry.id === wait.id)) return;
    if (state.boundary.atTurnBoundary === state.liveSession.session || this.host.isParked(runId)) this.host.parkOnWaits(runId, state);
  }

  /** The entry as recorded now: the store keeps the entry it was given, and only its phase can
   *  have moved since. A row's lookup can read a wait its open hook already settled. */
  private openedEntry<W extends Wait>(runId: string, wait: W): W {
    const latest = this.context.store.getRun(runId);
    const lookup = waitKindForWait(wait)?.lifecycle?.openedEntry;
    if (lookup) return lookup(wait, [...latest?.waits ?? [], ...latest?.lastWaits ?? []]) as W;
    return (latest?.waits?.find(entry => entry.id === wait.id) as W | undefined) ?? wait;
  }

  /** Where a process wait's exit file may sit: the run's worktree (the checkout for a run without
   *  one) and, unless turned off, the Squawk temp directory its agent gets as `TMPDIR`. */
  exitFileRoots(runId: string, run = this.context.store.getRun(runId)): ExitFileRoots {
    return { worktree: recordedDirectory(run, this.context.repoRoot), ...this.tmpDirRoot(runId) };
  }

  /** The run's temp directory root, absent when the feature is off or its setting or pointer is unusable
   *  (an invalid `HSQ_AGENT_TMPDIR` fails the spawn, not a wait refresh). */
  private tmpDirRoot(runId: string): { tmpDir?: string } {
    if (!agentTmpDirEnabled()) return {};
    try {
      return { tmpDir: resolveAgentTmpDir(this.context.dataDir, runId) };
    } catch (err) {
      if (err instanceof AgentTempDirError) return {};
      throw err;
    }
  }

  /** Start what resolves an open wait: the lifecycle its row registers. An overdue deadline
   *  (restart) resolves at once. A plugin kind's arm runs once per watch; a built-in kind's
   *  own guard keeps it idempotent across refreshes and recovery. */
  private armWait(runId: string, wait: Wait): void {
    if (this.context.disposed() || wait.phase !== 'open') return;
    const row = waitKindForWait(wait);
    if (!row && wait.kind === 'plugin') {
      console.warn(`[hsq] no wait adapter registered for plugin kind ${wait.pluginKind}; retaining wait ${wait.id}`);
      return;
    }
    // Only the user's answer, or a cancel, ends a wait without an arm hook: nothing to arm.
    if (!row?.lifecycle?.arm || (row.isPlugin && this.armedWatches.get(wait.id)?.armed)) return;
    const context = this.watchContext(runId, wait);
    this.armedWatches.get(wait.id)!.armed = true;
    row.lifecycle.arm(context);
  }

  /** The wait's watch context: the armed one, now reading this entry, or a new one. */
  private watchContext(runId: string, wait: Wait): WaitWatchContext {
    const current = this.armedWatches.get(wait.id);
    if (current) { current.context.wait = wait; return current.context; }
    const abort = new AbortController();
    const isCurrent = () => !abort.signal.aborted && !this.context.disposed() && this.armedWatches.get(wait.id)?.context === context;
    const context: WaitWatchContext = {
      runId, store: this.context.store, host: this.host, wait, signal: abort.signal,
      resolve: (result, observed, successor) => { if (isCurrent()) this.settleWait(runId, wait.id, result, observed, successor); },
      // Only a registration changes the note: a watch that updates an older copy keeps the current one.
      refresh: (previous, next, opts) => (isCurrent() ? this.refresh(runId, previous, withNoteOf(context.wait, next), undefined, undefined, opts?.restart) : false),
      disposed: () => this.context.disposed(),
      deadlineArmed: () => this.waitTimers.has(wait.id),
      armTimer: (delay, due) => { if (isCurrent()) this.armTimer(runId, context.wait, delay, () => { if (isCurrent()) due(); }); },
      armDeadline: (due = () => context.resolve()) => { if (isCurrent()) this.armDeadline(runId, context.wait, () => { if (isCurrent()) due(); }); },
      processes: this.processSupervisor,
      exitFileRoots: () => this.exitFileRoots(runId),
      worktreeDir: () => recordedDirectory(this.context.store.getRun(runId), this.context.repoRoot),
    };
    this.armedWatches.set(wait.id, { context, abort, armed: false });
    if (isPrWait(wait) && this.progress) this.context.store.stagePrs.follow(this.progress(), runId, wait, abort.signal);
    return context;
  }

  /** The wait's one timer. A newer timer clears the previous one, and disarm clears the current one. */
  private armTimer(runId: string, wait: Wait, delay: number, due: () => void): void {
    const previous = this.waitTimers.get(wait.id);
    if (previous) clearTimeout(previous.timer);
    const timer = watchDeadline({ deadline: 'deadline' in wait ? wait.deadline : undefined, delay }, deadlineSignal, () => {
      if (this.waitTimers.get(wait.id)?.timer !== timer) return;
      this.waitTimers.delete(wait.id);
      due();
    });
    this.waitTimers.set(wait.id, { runId, timer });
  }

  /** A timer, peer or subagent deadline. A stopping, stopped or finishing run takes no
   *  self-generated wake: the wait stays open for that transition to cancel, as the monitoring
   *  timer did before it was a wait. */
  private armDeadline(runId: string, wait: Wait, due: () => void): void {
    if (this.waitTimers.has(wait.id) || !('deadline' in wait) || wait.deadline === undefined) return;
    const fire = () => {
      const run = this.context.store.getRun(runId);
      if (!this.host.canProceedWithRun(runId, run)) return;
      due();
    };
    const delay = Date.parse(wait.deadline) - Date.now();
    if (delay <= 0) { fire(); return; }
    // The process clock stops while the computer sleeps, so a long timer is read again from the wall clock.
    const recheck = 'seconds' in wait && wait.seconds > TIMER_SESSION_MAX_SECONDS && delay > DEADLINE_RECHECK_MS;
    if (recheck) this.armTimer(runId, wait, DEADLINE_RECHECK_MS, () => { this.armDeadline(runId, wait, due); });
    else this.armTimer(runId, wait, delay, fire);
  }

  /** Stop everything that could still resolve this wait. */
  private disarmWait(waitId: string, reason: WaitDisarmReason = 'cancelled'): void {
    const watch = this.armedWatches.get(waitId);
    if (watch) {
      watch.abort.abort();
      this.armedWatches.delete(waitId);
    }
    const timer = this.waitTimers.get(waitId); if (timer) clearTimeout(timer.timer); this.waitTimers.delete(waitId);
    const retry = this.settleRetries.get(waitId); if (retry) clearTimeout(retry.timer); this.settleRetries.delete(waitId);
    this.workerResolveRetries.delete(waitId);
    if (watch) {
      try { waitKindForWait(watch.context.wait)?.lifecycle?.disarm?.(watch.context, reason); }
      catch (error) { console.warn(`[hsq] wait disarm hook failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  /** `resolveWait`, retried while its durable checkpoint is unavailable: a failed write may not
   *  drop the accepted intent or publish a false result. */
  settleWait(runId: string, waitId: string, result?: WaitResult, observed?: TaskWaitEntry | RequestWaitEntry, successor?: Wait): void {
    if (this.context.disposed() || this.settleRetries.has(waitId)) return;
    try { this.resolveWait(runId, waitId, result, observed, successor); }
    catch {
      console.warn(`[hsq] wait checkpoint unavailable; retaining result for retry.`);
      const timer = setTimeout(() => { this.settleRetries.delete(waitId); this.settleWait(runId, waitId, result, observed, successor); }, 1000);
      timer.unref(); this.settleRetries.set(waitId, { runId, timer });
    }
  }

  private disarmRun(runId: string, reason: WaitDisarmReason = 'cancelled'): void {
    for (const [id, watch] of [...this.armedWatches]) if (watch.context.runId === runId) this.disarmWait(id, reason);
    for (const [id, entry] of [...this.waitTimers]) if (entry.runId === runId) this.disarmWait(id, reason);
    for (const [id, retry] of [...this.settleRetries]) if (retry.runId === runId) this.disarmWait(id, reason);
  }

  /** Re-arm the caller's recovery snapshot. Do not re-read between waits: an overdue
   *  deadline can resolve synchronously, but the remaining snapshot entries still arm. */
  rearm(run: RunRecord): void {
    for (const wait of openWaits(run)) this.armWait(run.id, wait);
  }

  disposeWatches(): void {
    for (const id of [...this.armedWatches.keys()]) this.disarmWait(id, 'disposed');
    for (const row of registeredWaitKinds()) row.lifecycle?.dispose?.();
    this.processSupervisor.close();
  }
  disposeRetries(): void {
    for (const retry of this.settleRetries.values()) clearTimeout(retry.timer);
    this.settleRetries.clear();
  }
  dispose(): void {
    for (const entry of this.waitTimers.values()) clearTimeout(entry.timer);
    this.waitTimers.clear();
  }

  /** The open peer `task` waits of these runs whose named peer already wrote, settled, needed attention, or was deleted resolve now. */
  resolvePeerWaits(runIds: readonly string[]): void {
    const task = WAIT_KINDS.task;
    if (!task) return;
    for (const id of runIds) {
      for (const wait of task.select(openWaits(this.context.store.getRun(id) ?? {}))) {
        if (wait.relation === 'peer') this.resolvePeerWait(id, wait);
      }
    }
  }

  /** The wait's row re-observes its target now. True when the wait is no longer open. */
  private resolvePeerWait(runId: string, wait: Wait): boolean {
    if (this.context.disposed()) return false;
    return waitKindForWait(wait)?.lifecycle?.reconcile?.(this.watchContext(runId, wait)) ?? false;
  }

  /** Commit an open wait as resolved together with its lifecycle input (id = wait id, or an
   *  upgraded worker wait's `wakeInputId`), then queue the run's wake unless `opts.queueWake` is
   *  `false` (when an accepted Continue is already starting and its turn end will deliver owed
   *  waits). When `successor` is given (Standing PR Watch chain), resolves `waitId` and inserts
   *  the successor `open` entry in one atomic `commitOutcome` write, then arms the successor. When
   *  a Pending Finish run's watched PR merges, commits `pending-finish-merged` (`succeed-merged`)
   *  without waking an agent turn. Throws when the checkpoint fails; a wait no longer open is
   *  ignored. */
  resolveWait(
    runId: string,
    waitId: string,
    result?: WaitResult,
    observed?: TaskWaitEntry | RequestWaitEntry,
    successor?: Wait,
    opts?: { readonly queueWake?: boolean },
  ): void {
    const run = this.context.store.getRun(runId);
    const latest = run?.waits?.find(wait => wait.id === waitId);
    if (!run || !latest || latest.phase !== 'open') return;
    const resolvedAt = new Date().toISOString();
    const settled = settledWaitEntry(latest, result, observed, resolvedAt);
    if (this.tryCompletePendingFinishOnMerge(runId, run, settled, resolvedAt)) return;
    const state = this.host.active(runId);
    // The count includes a batch still awaiting acknowledgement. The kind row reads the durable
    // result so an empty dependency deadline is free, including at a spent budget.
    if (chargesBudget(settled) && this.budgetSpentFor(run, settled, state)) {
      this.host.wakeCapReached(runId, [latest], state);
      return;
    }
    const input: AgentInput = { id: waitInputId(settled), parentRunId: runId, source: 'lifecycle', createdAt: resolvedAt,
      text: waitResultText(settled, { workerStatus: this.workerStatus }) };
    if (successor || run.pendingFinish !== undefined) {
      const receipt = this.context.store.commitOutcome(runId, { kind: 'wait-resolved', wait: settled, ...(successor ? { successor } : {}), input });
      if (!receipt.committed) {
        if (this.armedWatches.has(waitId)) this.disarmWait(waitId, 'resolved');
        return;
      }
      if (this.armedWatches.has(waitId)) this.disarmWait(waitId, 'resolved');
      if (successor) this.armWait(runId, successor);
    } else {
      this.context.store.commitWait(runId, settled, input);
      if (this.armedWatches.has(waitId)) this.disarmWait(waitId, 'resolved');
    }
    if (opts?.queueWake === false) return;
    try { this.host.queueWaitWake(runId); }
    catch { this.host.retryWaitAdmission(runId); }
  }

  private budgetSpentFor(run: RunRecord, wait: Wait, state: ActiveRun | undefined): boolean {
    return wakeBudgetSpent(run, wakeSourceOf(wait), this.host.countAutomaticWakes(run.id), this.maxAutoContinues, timerWakes(run, state?.inputState));
  }

  /** Step in before `queueWaitWake` when a Pending Finish run's watched PR merges (spec §6–§7).
   *  Returns true when handled (either completed `done` or superseded by a terminal/stopping run). */
  private tryCompletePendingFinishOnMerge(runId: string, run: RunRecord, settled: Wait, resolvedAt: string): boolean {
    const pending = run.pendingFinish;
    if (!pending || !isPrWait(settled) || settled.result?.outcome !== 'merged' || settled.watchId !== pending.watchId) {
      return false;
    }
    const receipt = this.context.store.commitOutcome(runId, {
      kind: 'pending-finish-merged',
      exit: 'succeed-merged',
      watchId: pending.watchId,
      prKey: pending.prKey,
      waitId: settled.id,
      result: settled.result,
      at: resolvedAt,
    });
    if (!receipt.committed) {
      const current = this.context.store.getRun(runId);
      if (!current || current.stopping || (current.status !== 'running' && current.status !== 'waiting')) {
        if (this.armedWatches.has(settled.id)) this.disarmWait(settled.id, 'cancelled');
        return true;
      }
      return false;
    }
    this.disarmRun(runId, 'cancelled');
    this.host.forgetWakes(runId);
    this.recordPendingFinishMergeEvents(runId, pending, receipt.clearedCards);
    this.host.onPendingFinishMerged?.(runId);
    const latestRun = this.context.store.getRun(runId);
    this.host.reconcileWorkerWaits(latestRun?.delegation?.role === 'worker' ? latestRun.delegation.parentRunId : runId);
    return true;
  }

  private recordPendingFinishMergeEvents(
    runId: string,
    pending: NonNullable<RunRecord['pendingFinish']>,
    clearedCards: readonly { id: string; kind: string }[] | undefined,
  ): void {
    try {
      for (const card of clearedCards ?? []) {
        this.context.store.eventLog.appendEvent(runId, {
          type: 'card.cleared',
          cardId: card.id,
          kind: card.kind,
          resolvedBy: 'auto-clear',
        });
      }
      const summary = pending.summary?.trim();
      this.context.store.eventLog.appendEvent(runId, {
        type: 'lifecycle',
        message: summary ? `PR ${pending.prKey} merged — run completed (${summary})` : `PR ${pending.prKey} merged — run completed`,
      });
    } catch (error) {
      console.warn(`[hsq] pending finish merge audit log failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** A worker's current status, as a worker wait's result names it. */
  readonly workerStatus = (workerId: string): string => this.context.store.getRun(workerId)?.status ?? 'unavailable';

  resolveWorkerWait(runId: string, entry: TaskWaitEntry | RequestWaitEntry, observed: TaskWaitEntry | RequestWaitEntry): boolean {
    // The deadline stays armed until the resolution is durable. A failed write is retried in a
    // second, since nothing else may touch this family again before the deadline.
    try { this.resolveWait(runId, entry.id, undefined, observed); }
    catch {
      if (!this.workerResolveRetries.has(entry.id)) console.warn(`[hsq] worker wait checkpoint failed; retrying in 1 second`);
      this.disarmWait(entry.id, 'resolved');
      this.workerResolveRetries.add(entry.id);
      waitKindForWait(entry)?.lifecycle?.rearm?.(this.watchContext(runId, entry), 1_000);
      return false;
    }
    this.disarmWait(entry.id, 'resolved');
    return true;
  }

  /** Keep watches armed until cancellation is durable. A skipped write disarms nothing. */
  cancel(runId: string, ids: readonly string[], opts: CancelWaitsOptions = {}): Wait[] {
    let settled: Wait[];
    try {
      ({ settled } = this.context.store.commitOutcome(runId, {
        kind: 'cancelled', waitIds: ids, ...(opts.superseded ? { superseded: true } : {}), ...(opts.successor ? { successor: opts.successor } : {}),
      }));
    } catch (error) {
      if (opts.onCommitFailure !== 'skip') throw error;
      console.warn(`${opts.log ?? `[hsq] wait cancellation failed`}: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
    for (const id of ids) this.disarmWait(id, 'cancelled');
    if (opts.successor && settled.length) this.startOpened(runId, opts.successor, true);
    return settled;
  }

  private claimRunForWithdraw(runId: string): { ok: true; run: RunRecord } | Extract<WithdrawPrWatchResult, { ok: false }> {
    const initial = this.context.store.getRun(runId);
    if (!initial) return { ok: false, status: 404, code: 'run_not_found', error: 'Task not found.' };
    if (this.context.store.claims.writeRefusal(runId)) {
      return { ok: false, status: 409, code: 'run_owned_by_other_process', error: 'Task is controlled by another Squawk process.' };
    }
    const family = familyOf(initial);
    if (!this.context.store.claims.claimFamilies([family]).has(family)) {
      return { ok: false, status: 409, code: 'run_owned_by_other_process', error: 'Task is controlled by another Squawk process.' };
    }
    const run = this.context.store.getRun(runId);
    if (!run) return { ok: false, status: 404, code: 'run_not_found', error: 'Task not found.' };
    if (!['queued', 'running', 'waiting'].includes(run.status)) {
      return { ok: false, status: 409, code: 'run_not_active', error: 'Task is already finished; no PR watch is active.' };
    }
    return { ok: true, run };
  }

  private recordWithdrawWatchEvent(runId: string, prLabel: string, clearedPendingFinish: boolean): void {
    try {
      this.context.store.eventLog.appendEvent(runId, {
        type: 'lifecycle',
        message: clearedPendingFinish
          ? `Standing PR watch withdrawn for ${prLabel} (Pending Finish cleared)`
          : `Standing PR watch withdrawn for ${prLabel}`,
      });
    } catch (error) {
      console.warn(`[hsq] withdraw watch audit log failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Operator withdraw of a Standing PR Watch chain by `watchId` (spec §8, Table 1): acquires the
   * family claim, atomically cancels every open/resolved link in the chain and clears matching
   * `pendingFinish`, disarms with reason `'cancelled'` so the 16-watch slot is released, and leaves
   * a running task running or a parked task waiting on the human.
   */
  withdrawPrWatch(runId: string, watchId: string): WithdrawPrWatchResult {
    const claimed = this.claimRunForWithdraw(runId);
    if (!claimed.ok) return claimed;
    const { run } = claimed;
    const matching = (run.waits ?? []).filter(
      (wait) => isPrWait(wait) && wait.watchId === watchId && (wait.phase === 'open' || wait.phase === 'resolved'),
    );
    const clearedPendingFinish = run.pendingFinish?.watchId === watchId;
    if (matching.length === 0 && !clearedPendingFinish) {
      const seenSettled = [...(run.waits ?? []), ...(run.lastWaits ?? [])].some(
        (wait) => isPrWait(wait) && wait.watchId === watchId,
      );
      return seenSettled
        ? { ok: false, status: 409, code: 'watch_already_ended', error: 'Standing PR watch has already ended.' }
        : { ok: false, status: 404, code: 'watch_not_found', error: 'Standing PR watch not found.' };
    }
    const waitIds = matching.map((wait) => wait.id);
    const pr = matching.find((wait) => isPrWait(wait));
    const prLabel = pr ? `${pr.repository}#${pr.prNumber}` : run.pendingFinish?.prKey ?? watchId;
    const receipt = this.context.store.commitOutcome(runId, {
      kind: 'cancelled',
      waitIds,
      ...(clearedPendingFinish ? { clearPendingFinishWatchId: watchId } : {}),
    });
    if (!receipt.committed) {
      return { ok: false, status: 409, code: 'watch_already_ended', error: 'Standing PR watch has already ended.' };
    }
    for (const id of waitIds) this.disarmWait(id, 'cancelled');
    // Release the 16-watch cockpit slot and clear live progress even if the wait was recovered or resolved.
    this.host.ciSupervisor().releaseStandingWatch?.(watchId);
    this.recordWithdrawWatchEvent(runId, prLabel, clearedPendingFinish);
    return { ok: true, watchId, clearedPendingFinish };
  }

  /** The operator's withdrawal of one wait. Only a Standing PR Watch has one: it ends its whole chain. */
  private withdrawByOperator(runId: string, wait: Wait): WaitRowActionResult {
    if (!isPrWait(wait) || !wait.watchId) return ACTION_NOT_AVAILABLE;
    const result = this.withdrawPrWatch(runId, wait.watchId);
    return result.ok ? { ok: true } : { ok: false, status: result.status, code: result.code, error: result.error };
  }

  /**
   * Performs an action of one display row of a wait. The row and the action must be in the
   * projection `run.waitDisplay` offers now; the wait's kind performs it through `act`.
   */
  async performRowAction(runId: string, waitId: string, request: WaitRowActionRequest): Promise<WaitRowActionResult> {
    const run = this.context.store.getRun(runId);
    if (!run) return { ok: false, status: 404, code: 'run_not_found', error: 'Task not found.' };
    const wait = (run.waits ?? []).find(entry => entry.id === waitId);
    if (!wait) {
      return (run.lastWaits ?? []).some(entry => entry.id === waitId)
        ? { ok: false, status: 409, code: 'wait_already_ended', error: 'This wait has already ended.' }
        : { ok: false, status: 404, code: 'wait_not_found', error: 'Wait not found.' };
    }
    const row = openRowsOfWait(run, waitId, this.context.store)
      .find(entry => entry.id === request.rowId && entry.actions?.some(action => action.id === request.actionId));
    const act = waitKindForWait(wait)?.act;
    if (!row || !act) return ACTION_NOT_AVAILABLE;
    try {
      return await act(wait, request, { runId, run, row, withdraw: () => this.withdrawByOperator(runId, wait) });
    } catch (error) {
      console.warn(`[hsq] wait row action ${request.actionId} failed: ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, status: 500, code: 'action_failed', error: 'The action failed. Try again.' };
    }
  }

  /**
   * Cancel every open or resolved wait of a run without waking the agent: stop, Finish, cancel,
   * deletion, DONE and any terminal status. Human input cancels none (hearsay-tools/cezarion#1233).
   * A failed commit leaves the record as a crash would and never stops the disarm, so Stop still
   * reaches the session when the store is closed or broken (hearsay-tools/cezarion#1234).
   */
  cancelAll(runId: string): void {
    const before = this.context.store.getRun(runId)?.waits ?? [];
    const remaining = (this.context.store.getRun(runId)?.waits ?? []).map(wait => wait.id);
    try { if (remaining.length) this.context.store.commitOutcome(runId, { kind: 'cancelled', waitIds: remaining }); }
    catch (error) { console.warn(`[hsq] wait cancellation failed: ${error instanceof Error ? error.message : String(error)}`); }
    for (const wait of before) this.disarmWait(wait.id, 'cancelled');
    this.forgetRun(runId);
  }

  /** Stop every watch, timer, retry and queued wake a run's waits hold in memory. */
  forgetRun(runId: string): void {
    this.host.abortRegistrations(runId);
    this.disarmRun(runId);
    this.host.forgetWakes(runId);
  }
}
