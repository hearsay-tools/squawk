import { waitKindRow, type WaitRegistryPort, type WaitRequestContext, type WaitRequestHost } from './wait-kind-registry.ts';
import { pluginWaitEntrySchema, type Wait } from '@open-mercato/cezar-contract/waits';
import { warnRegistrationRefused, type WaitEngine } from './wait-engine.ts';
import { WAIT_KINDS, routeRegistration, waitPolicyForWait, waitRequestRow } from './wait-kinds.ts';
import { wakeBudgetSpent, type WakeSource } from './wake-budget.ts';
import { timerWakes } from './wake-ledger.ts';
import { openRegistered, parsePluginWaitRequest, registrationIdentity, replayRegistration, repeatRegistration, type RegistrationIdentity } from './wait-registration.ts';
import { workerWaitRequestSchema, type WorkerWait } from '@open-mercato/cezar-contract/delegation';
import { requestWaitRequestSchema, type RequestWaitRequest } from '@open-mercato/cezar-contract/conversations';
import { workerWaitEntryToLegacy } from '@open-mercato/cezar-contract/waits';
import { randomUUID } from 'node:crypto';
import type { RunModuleContext } from './types.ts';
import type { ActiveRun } from '../active-run.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { WorkerWaitRequest } from '@open-mercato/cezar-contract/delegation';
import { type AskErrorCode, type WaitErrorCode, type WaitVia, type PrWaitEntry, type TimerWaitEntry, type TaskWaitEntry, type DeadlinedTaskWaitEntry, type RequestWaitEntry, type DeadlinedRequestWaitEntry, type ProcessWaitEntry, type TaskWaitFor, type TaskWaitRelation } from '@open-mercato/cezar-contract/waits';
import { squawkAskRequestSchema, squawkWaitRequestSchema, type BuiltInSquawkWaitRequest, type SquawkAskRequest, type SquawkWaitRequest, type SquawkWaitRequestInput } from '@open-mercato/cezar-contract/wait-tools';

import { askErrorMessage, InvalidWaitRequest, waitErrorMessage, waitFieldRefusal } from '../../ci-wait/errors.ts';
import { AskAttachmentRefusal, cardAttachmentRefusal } from './card-attachments.ts';
import { openAskCardOf } from './question-card-actions.ts';
import { toolSessionRefusal } from './squawk-tools.ts';
import { identicalWait, timerWaitEntry, processWaitEntry } from '../waits.ts';
import { isSessionLeader } from '../../core/session-process.ts';
import { probeProcessWait } from '../../process-wait/supervisor.ts';
import { confineExitFile } from '../../process-wait/exit-file.ts';
import { processStartToken, recordedProcessLive } from '../../core/process-stat.ts';

/** CI identity stays live across registration and rotates at the existing turn boundaries. */
export class WaitGroup {
  #ciTurnId: string | undefined;
  constructor() { Object.freeze(this); }
  get ciTurnId(): string | undefined { return this.#ciTurnId; }
  ensureCiTurn(): string { return this.#ciTurnId ??= randomUUID(); }
  rotateCiTurn(turnId: string): void { this.#ciTurnId = turnId; }
}

Object.freeze(WaitGroup.prototype);
type RegisteredWait = Extract<Wait, { kind: 'plugin' }> | PrWaitEntry | TimerWaitEntry | TaskWaitEntry | RequestWaitEntry | ProcessWaitEntry;
const OPEN_REGISTERED = openRegistered;
Object.freeze(WaitGroup);
export function createWaitGroup(): WaitGroup { return new WaitGroup(); }

/** Feature wait kinds add their own services through `WaitFeatureServices`. */
interface WaitRegistryHost extends WaitRequestHost {
  waitEngine: WaitEngine;
  active(id: string): ActiveRun | undefined;
  workerExecutionStopped(id: string): boolean;
  countAutomaticWakes(id: string): number;
  reconcileWorkerWaits(family?: string): void;
  /** `squawk_ask` opens a `question` card (`CardController.openAskCard`). */
  openAskCard(id: string, ask: SquawkAskRequest, state: ActiveRun): { waitId: string; cardId: string };
  /** `squawk_cancel_wait` on a question card (`CardController.withdrawQuestion`). */
  withdrawQuestion(id: string, waitOrCardId: string): { cleared: true } | { cleared: false; code: 'card_submitting' | 'blocking_card' } | undefined;
}

export class WaitRegistry {
  /** Registrations in flight, by wait key: keyed by wait, not by run (ADR 0061). */
  readonly pendingRegistrations = new Map<string, { runId: string; abort: AbortController; promise: Promise<Wait> }>();
  /** What a feature's registration reaches of this registry. */
  private readonly port: WaitRegistryPort;
  constructor(private readonly context: RunModuleContext, private readonly host: WaitRegistryHost, private readonly maxAutoContinues: number) {
    this.port = {
      get store() { return context.store; },
      get engine() { return host.waitEngine; },
      disposed: () => context.disposed(),
      active: id => host.active(id),
      reconcileWorkerWaits: family => host.reconcileWorkerWaits(family),
    };
  }
  abortRegistrations(runId: string): void {
    for (const [key, registration] of this.pendingRegistrations) {
      if (registration.runId !== runId) continue;
      registration.abort.abort(); this.pendingRegistrations.delete(key);
    }
  }

  dispose(): void {
    for (const task of this.pendingRegistrations.values()) task.abort.abort();
    this.pendingRegistrations.clear();
  }
  /** `hsq worker wait`: an alias into the wait list, answered in the legacy `WorkerWait` shape. */
  registerWorkerWait(parentId: string, request: WorkerWaitRequest): WorkerWait {
    const parsed = workerWaitRequestSchema.parse(request);
    return workerWaitEntryToLegacy(WAIT_KINDS.task.registerTask(this.port, parentId, {
      ids: parsed.workerIds,
      ...(parsed.mode === undefined ? {} : { mode: parsed.mode }),
      timeoutSeconds: parsed.timeoutSeconds,
    }, 'cez-worker-wait', undefined, 'supervised'));
  }

  /** A supervised `task` or `request` wait in the list, registered by its row. */
  registerWorkerListWait(runId: string, request: { workerIds?: string[]; requestIds?: string[] | undefined; mode?: WorkerWaitRequest['mode']; timeoutSeconds: number },
    via: 'squawk_wait' | 'cez-worker-wait', registration?: RegistrationIdentity): DeadlinedTaskWaitEntry | DeadlinedRequestWaitEntry {
    if (request.workerIds) {
      return WAIT_KINDS.task.registerTask(this.port, runId, {
        ids: request.workerIds,
        ...(request.mode === undefined ? {} : { mode: request.mode }),
        timeoutSeconds: request.timeoutSeconds,
      }, via, registration, 'supervised');
    }
    return WAIT_KINDS.request.registerList(this.port, runId, {
      requestIds: request.requestIds ?? [],
      ...(request.mode === undefined ? {} : { mode: request.mode }),
      timeoutSeconds: request.timeoutSeconds,
    }, via, registration);
  }

  /** Squawk's wait on the workers or requests the completion gate named, registered by its row. */
  registerCompletionWait(runId: string, workerIds: string[], requestIds?: string[]): TaskWaitEntry | RequestWaitEntry | undefined {
    if (requestIds?.length) return WAIT_KINDS.request.registerCompletion(this.port, runId, requestIds);
    return WAIT_KINDS.task.registerCompletion(this.port, runId, workerIds);
  }

  /** Both roles can select their own requests without acquiring worker-management authority.
   *  `hsq message wait --request`: an alias into the wait list. */
  registerRequestWait(runId: string, request: RequestWaitRequest): WorkerWait {
    const parsed = requestWaitRequestSchema.parse(request);
    return workerWaitEntryToLegacy(WAIT_KINDS.request.registerList(this.port, runId, parsed, 'cez-worker-wait'));
  }

  /** `hsq message wait --peer`, registered on the core `task` row with `expectedRelation: 'peer'`. */
  registerPeerWait(runId: string, request: { peerIds: string[]; timeoutSeconds: number }, via: 'squawk_wait' | 'cez-message-wait', registration?: RegistrationIdentity): DeadlinedTaskWaitEntry {
    return WAIT_KINDS.task.registerTask(this.port, runId, { ids: request.peerIds, timeoutSeconds: request.timeoutSeconds }, via, registration, 'peer');
  }

  /** Unified task wait (`POST /runs/wait` for task actors, E6 Decision 1 & P2). */
  registerTaskWait(
    runId: string,
    request: { ids: string[]; mode?: WorkerWaitRequest['mode']; for?: TaskWaitFor[]; timeoutSeconds: number },
    via: 'task_wait' | 'squawk_wait' | 'cez-worker-wait' | 'cez-message-wait',
    expectedRelation?: TaskWaitRelation,
  ): DeadlinedTaskWaitEntry {
    return WAIT_KINDS.task.registerTask(this.port, runId, request, via, undefined, expectedRelation);
  }

  /** `hsq message cancel-wait` on a peer `task` wait, through its row; a settled one comes back as it is. */
  cancelPeerWait(runId: string, waitId: string): DeadlinedTaskWaitEntry {
    return WAIT_KINDS.task.cancelPeer(this.port, runId, waitId) as DeadlinedTaskWaitEntry;
  }

  /** The checks every wait registration shares: the session that called is the run's current one,
   *  and no root finish blocks it. Refusals throw `{ code }`. */
  private registrationGate(runId: string, generation: string, capabilitySignal?: AbortSignal) {
    const state = this.host.active(runId);
    const refuse = (code: WaitErrorCode | Exclude<AskErrorCode, 'cards_full' | 'attachment_not_found'>): never => {
      // Fixed codes only: no tool arguments, credentials or provider diagnostics.
      warnRegistrationRefused(code);
      throw Object.assign(new Error(code === 'autonomous_run' ? askErrorMessage(code) : waitErrorMessage(code)), { code });
    };
    const assertCanRegister = () => {
      const refused = toolSessionRefusal(this.context.store.getRun(runId), state, this.host.active(runId), generation, capabilitySignal, this.context.disposed());
      const run = this.context.store.getRun(runId);
      if (refused || !run || !state) return refuse(refused ?? 'run_missing');
      if (this.host.workerExecutionStopped(runId)) refuse('worker_execution_stopped');
      if (this.host.executionBlockedByRootFinish(run)) refuse('root_finish_pending');
      return { state, run };
    };
    return { refuse, assertCanRegister };
  }

  /**
   * `squawk_ask` (hearsay-tools/squawk#5226): after the session gate, open a blocking `question`
   * card on the run's card barrier. Every different ask opens its own card; an exact repeat returns
   * the open one. An autonomous run assumes and continues instead, until its automatic wakes are spent.
   */
  async registerAsk(runId: string, request: SquawkAskRequest, generation: string, capabilitySignal?: AbortSignal): Promise<{ waitId: string; cardId: string }> {
    const ask = squawkAskRequestSchema.parse(request);
    const { refuse, assertCanRegister } = this.registrationGate(runId, generation, capabilitySignal);
    const { state: active } = assertCanRegister();
    active.waitIdentity.ensureCiTurn();
    if (active.boundary.autonomous && !this.budgetSpent(runId, 'turn')) refuse('autonomous_run');
    if (ask.attachments?.length && !openAskCardOf(this.context.store.getRun(runId), ask)) {
      const refused = await cardAttachmentRefusal(this.context.store, runId, ask.attachments);
      if (refused) throw new AskAttachmentRefusal(refused);
      // The session can end while the artifacts are read.
      return this.host.openAskCard(runId, ask, assertCanRegister().state);
    }
    return this.host.openAskCard(runId, ask, active);
  }

  /**
   * Open a built-in or plugin wait from `squawk_wait` (hearsay-tools/cezarion#1233). Trusted
   * capability callbacks supply run identity; the model supplies only the request. Refusals throw
   * `{ code }`. A row that registers its own handler serves its request after the shared gate;
   * timers and processes keep their core routes. A repeat returns the open wait it repeats, with
   * the note `repeatRegistration` gives it.
   */
  async registerWait(runId: string, request: SquawkWaitRequestInput, via: WaitVia, generation: string, capabilitySignal?: AbortSignal): Promise<RegisteredWait> {
    const plugin = waitKindRow(request.kind);
    if (plugin?.isPlugin) return this.registerPluginWait(runId, request, via, generation, capabilitySignal);
    const parsed = squawkWaitRequestSchema.parse(request) as BuiltInSquawkWaitRequest;
    const registration = registrationIdentity(parsed);
    const replay = replayRegistration(this.context.store.getRun(runId), registration);
    if (replay) return replay as RegisteredWait;
    const { refuse, assertCanRegister } = this.registrationGate(runId, generation, capabilitySignal);
    const { state: active, run } = assertCanRegister();
    const handler = waitRequestRow(parsed.kind).registerRequest;
    if (handler) {
      const request = parsed as BuiltInSquawkWaitRequest;
      return await handler(request, this.requestContext({ runId, run, state: active, via, generation, registration, refuse, assertCanRegister }, request, capabilitySignal)) as RegisteredWait;
    }
    return routeRegistration<RegisteredWait | Promise<RegisteredWait>>(parsed, {
      process: request => this.registerProcessWait(runId, active, run, request, via, active.waitIdentity.ensureCiTurn(), registration),
      timer: request => {
        const turnId = active.waitIdentity.ensureCiTurn();
        const repeated = this.repeatOrRefuseFull(runId, run, request, turnId, registration, refuse);
        if (repeated) return repeated;
        this.checkAutomaticWaitAdmission('timer', runId, refuse);
        const wait = timerWaitEntry(request, via, turnId, Date.now());
        return this.host.waitEngine.open(runId, active, wait, OPEN_REGISTERED(registration)).wait!;
      },
    });
  }

  /** What a row's request handler reads and calls, bound to this request. */
  private requestContext(base: Pick<WaitRequestContext, 'runId' | 'run' | 'state' | 'via' | 'generation' | 'registration' | 'refuse' | 'assertCanRegister'>,
    request: BuiltInSquawkWaitRequest, capabilitySignal: AbortSignal | undefined): WaitRequestContext {
    const { runId, run, state, registration, refuse } = base;
    return { ...base, store: this.context.store, host: this.host, port: this.port,
      turnId: () => state.waitIdentity.ensureCiTurn(),
      hasRoom: current => this.host.waitEngine.hasRoom(current),
      repeat: (wait, timeoutSeconds) => repeatRegistration(this.port, runId, wait, { timeoutSeconds, note: request.note }, registration),
      repeatOrRefuseFull: turnId => this.repeatOrRefuseFull(runId, run, request, turnId, registration, refuse),
      open: wait => this.host.waitEngine.open(runId, state, wait, OPEN_REGISTERED(registration)).wait!,
      refresh: (previous, next) => {
        this.host.waitEngine.refresh(runId, previous, next, 'persistence', registration, true);
        return next;
      },
      inFlight: (key, timeoutSeconds, start) => this.inFlight(runId, key, { timeoutSeconds, note: request.note }, registration, capabilitySignal, start),
    };
  }

  /** One registration per key at a time. A second caller awaits the first and repeats its wait;
   *  the run's abort, the registry's dispose or the capability signal ends a lookup in flight. */
  private async inFlight(runId: string, key: string, request: { timeoutSeconds: number; note: string | undefined }, registration: RegistrationIdentity | undefined,
    capabilitySignal: AbortSignal | undefined, start: (signal: AbortSignal) => Promise<Wait>): Promise<Wait> {
    const pending = this.pendingRegistrations.get(key);
    if (pending) {
      const wait = await pending.promise;
      return repeatRegistration(this.port, runId, wait, request, registration);
    }
    const abort = new AbortController();
    const signal = capabilitySignal ? AbortSignal.any([abort.signal, capabilitySignal]) : abort.signal;
    const promise = start(signal);
    this.pendingRegistrations.set(key, { runId, abort, promise });
    try { return await promise; }
    finally { if (this.pendingRegistrations.get(key)?.abort === abort) this.pendingRegistrations.delete(key); }
  }

  private async registerPluginWait(runId: string, request: SquawkWaitRequestInput, via: WaitVia, generation: string, capabilitySignal?: AbortSignal) {
    const row = waitKindRow(request.kind)!;
    if (!row.register) throw new InvalidWaitRequest(waitFieldRefusal('kind'));
    const { note, ...parsed } = parsePluginWaitRequest(row, request);
    row.canonicalizePlugin?.(parsed);
    const { refuse, assertCanRegister } = this.registrationGate(runId, generation, capabilitySignal);
    const { state, run } = assertCanRegister();
    const turnId = state.waitIdentity.ensureCiTurn();
    const registration = registrationIdentity(request);
    const replay = replayRegistration(run, registration);
    if (replay) return replay as Extract<RegisteredWait, { kind: 'plugin' }>;
    const duplicate = (current: RunRecord) => current.waits?.find(wait => wait.kind === 'plugin' && wait.pluginKind === row.kind && wait.phase === 'open' && row.duplicatePlugin?.(wait, parsed, turnId));
    const repeated = duplicate(run);
    if (repeated) return repeatRegistration(this.port, runId, repeated, { note }, registration) as Extract<RegisteredWait, { kind: 'plugin' }>;
    if (!this.host.waitEngine.hasRoom(run)) refuse('capacity');
    if (row.timersDisabled && this.context.semaphore.monitoringWakeIntervalMinutes() === null) refuse('timers_disabled');
    if (row.refusesSpentBudget && this.budgetSpent(runId, 'turn')) refuse('wake_budget_spent');
    const wait = pluginWaitEntrySchema.parse({ ...await row.register(parsed, { runId, turnId, via, now: Date.now(), signal: capabilitySignal }), ...(note === undefined ? {} : { note }) });
    const { run: latest } = assertCanRegister();
    if (state.waitIdentity.ciTurnId !== turnId) refuse('turn_changed');
    // Another operation may have committed the same wait while this handler yielded.
    const concurrent = duplicate(latest);
    if (concurrent) return repeatRegistration(this.port, runId, concurrent, { note }, registration) as Extract<RegisteredWait, { kind: 'plugin' }>;
    if (wait.pluginKind !== row.kind || wait.phase !== 'open') refuse('invalid_request');
    return this.host.waitEngine.open(runId, state, wait, OPEN_REGISTERED(registration)).wait!;
  }

  /** A registration that repeats an open wait returns it; otherwise a full list refuses it.
   *  Counted as the store counts them, so a registration accepted here is never refused there. */
  private repeatOrRefuseFull(runId: string, run: RunRecord, request: BuiltInSquawkWaitRequest, turnId: string,
    registration: RegistrationIdentity | undefined, refuse: (code: WaitErrorCode) => never): PrWaitEntry | TimerWaitEntry | ProcessWaitEntry | undefined {
    const existing = identicalWait(run.waits ?? [], request, turnId);
    if (existing) return repeatRegistration(this.port, runId, existing, { timeoutSeconds: waitRequestRow(request.kind).requestedTimeout(request), note: request.note }, registration) as typeof existing;
    if (!this.host.waitEngine.hasRoom(run)) refuse('capacity');
    return undefined;
  }

  /** The two automatic kinds share refusal rules, but keep each caller's error policy. */
  private checkAutomaticWaitAdmission(kind: 'timer' | 'process', runId: string, refuse: (code: WaitErrorCode) => never): void {
    const row = WAIT_KINDS[kind];
    if (row.timersDisabled && this.context.semaphore.monitoringWakeIntervalMinutes() === null) refuse('timers_disabled');
    if (row.refusesSpentBudget && this.budgetSpent(runId, row === WAIT_KINDS.timer ? 'timer' : 'turn')) refuse('wake_budget_spent');
  }

  private budgetSpent(runId: string, source: WakeSource): boolean {
    const run = this.context.store.getRun(runId);
    return wakeBudgetSpent(run, source, this.host.countAutomaticWakes(runId), this.maxAutoContinues, timerWakes(run, this.host.active(runId)?.inputState));
  }

  /**
   * A process wait (hearsay-tools/cezarion#1446, spec § Process wait decisions). Squawk refuses only
   * what it cannot watch to an end: another user's PID, its own, and an agent session's leader;
   * the agent's shell can already observe any process of its own, so there is no ownership proof.
   * A PID already gone is no error: the command was fast, and the wait resolves at once from its
   * exit file, or as exited.
   */
  private registerProcessWait(runId: string, active: ActiveRun, run: RunRecord, request: Extract<SquawkWaitRequest, { kind: 'process' }>, via: WaitVia, turnId: string, registration?: RegistrationIdentity): ProcessWaitEntry {
    const refuse = (code: WaitErrorCode): never => { throw Object.assign(new Error(waitErrorMessage(code)), { code }); };
    this.checkAutomaticWaitAdmission('process', runId, refuse);
    const roots = this.host.waitEngine.exitFileRoots(runId, run);
    let exitFile: string | undefined;
    if (request.exit_file !== undefined) {
      const confined = confineExitFile(request.exit_file, roots, request.pid);
      if (!confined.ok) return refuse('exit_file_outside');
      exitFile = confined.path;
    }
    if (request.pid === process.pid || isSessionLeader(request.pid)) refuse('process_not_allowed');
    try { process.kill(request.pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') refuse('process_not_owned'); }
    const live = recordedProcessLive({ pid: request.pid });
    const startToken = live ? processStartToken(request.pid) : undefined;
    const existing = identicalWait(run.waits ?? [], request, turnId, { ...(startToken === undefined ? {} : { startToken }), ...(exitFile === undefined ? {} : { exitFile }) });
    if (existing && WAIT_KINDS.process.is(existing)) return repeatRegistration(this.port, runId, existing, { timeoutSeconds: request.timeout_seconds, note: request.note }, registration) as ProcessWaitEntry;
    if (!this.host.waitEngine.hasRoom(run)) refuse('capacity');
    const now = Date.now();
    const wait = processWaitEntry(request, via, turnId, now, startToken, exitFile);
    // A PID already gone resolves at once from its exit file, or as exited: no watch arms.
    const settled = live ? {} : { result: probeProcessWait({ pid: wait.pid, deadline: wait.deadline, roots, ...(exitFile === undefined ? {} : { exitFile }) }, now) };
    return this.host.waitEngine.open(runId, active, wait, { ...OPEN_REGISTERED(registration), ...settled }).wait!;
  }

  /**
   * The agent's `squawk_cancel_wait`. An open wait is cancelled with its watch or timer, and no
   * result for it is ever delivered. A resolved wait is already owed: cancelling it is a no-op and
   * its result arrives with the next wake. A settled or unknown id is `not_found`. A question card is
   * withdrawn by its `card_id`, or by the barrier wait while it is the barrier's one card (spec R2).
   * A native ask the user already sees is theirs to answer (`human_question`).
   */
  cancelWait(runId: string, waitId: string, generation: string): { cancelled: true } | { cancelled: false; code: 'not_found' | 'already_resolved' | 'human_question' | 'blocking_card' } {
    const state = this.host.active(runId);
    if (this.context.disposed() || !state || state.liveSession.ciGeneration !== generation) {
      throw Object.assign(new Error(waitErrorMessage('generation_mismatch')), { code: 'generation_mismatch' });
    }
    const question = this.host.withdrawQuestion(runId, waitId);
    if (question?.cleared) return { cancelled: true };
    if (question) return { cancelled: false, code: 'blocking_card' };
    const wait = this.context.store.getRun(runId)?.waits?.find(entry => entry.id === waitId);
    if (!wait) return { cancelled: false, code: 'not_found' };
    if (wait.phase !== 'open') return { cancelled: false, code: 'already_resolved' };
    const cancellable = waitPolicyForWait(wait).cancellable;
    if (cancellable === 'never') return { cancelled: false, code: WAIT_KINDS.card.is(wait) ? 'blocking_card' : 'human_question' };
    if (cancellable === 'unshown' && 'askSeq' in wait && wait.askSeq !== undefined) return { cancelled: false, code: 'human_question' };
    this.host.waitEngine.cancel(runId, [waitId]);
    return { cancelled: true };
  }

}
