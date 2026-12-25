import { registeredAgentTools, type AgentToolSession } from '../../ci-wait/tool-registry.ts';
import { registrationToolHandler } from './wait-registration-tool.ts';
import { randomUUID } from 'node:crypto';
import type { AgentToolCallMeta } from '../../core/agent-runner.ts';
import type { CiToolSession, SquawkToolHandlers } from '../../ci-wait/controller.ts';
import type { RunStore, RunRecord } from '../../runs/store.ts';
import type { ActiveRun } from '../active-run.ts';
import type { FacadeHost, RunModuleContext } from './types.ts';
import { askErrorMessage, waitErrorMessage } from '../../ci-wait/errors.ts';
import type { SquawkActionAnswer, SquawkActionRequest } from '@open-mercato/cezar-contract/cards';
import type { SquawkReportAnswer, TaskReport } from '@open-mercato/cezar-contract/task-report';
import { askErrorCodeSchema, type WaitVia, type PrWaitEntry, type TimerWaitEntry, type TaskWaitEntry, type RequestWaitEntry, type ProcessWaitEntry } from '@open-mercato/cezar-contract/waits';
import { type SquawkAskAnswer, type SquawkCancelWaitAnswer, type SquawkWaitRequestInput, type SquawkAskRequest, type SquawkDoneRequest, type SquawkDoneAnswer } from '@open-mercato/cezar-contract/wait-tools';
import { CANCEL_MESSAGES, openWaitList } from '../waits.ts';
import { AskAttachmentRefusal } from './card-attachments.ts';
import { openHumanWaitsNotice } from './launch-context.ts';

/** How long a tool call waits for a keyed plugin service after recovery (hearsay-tools/cezarion#1465). */
const TOOL_SERVICE_READY_MS = 30_000;
export class PluginToolServicesSlot {
  constructor(_context: RunModuleContext, private readonly cockpitAttached: () => boolean) {}
  private readonly services = new Map<string, unknown>();
  private readonly waiters = new Map<string, Set<() => void>>();

  setToolService(key: string, service: unknown): void {
    if (service === undefined) {
      this.services.delete(key);
      return;
    }
    this.services.set(key, service);
    const pending = this.waiters.get(key);
    if (pending) {
      for (const wake of [...pending]) wake();
    }
  }

  async awaitToolService<T = unknown>(key: string, signal: AbortSignal): Promise<T | undefined> {
    const existing = this.services.get(key);
    if (existing !== undefined || !this.cockpitAttached()) return existing as T | undefined;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        const set = this.waiters.get(key);
        set?.delete(done);
        if (set?.size === 0) this.waiters.delete(key);
        resolve();
      };
      // bound: the CLI's 30 s startup retry; the server attaches the service right after recovery.
      // A local awaited pause of one tool call, not a liveness bound of the run.
      // oxlint-disable-next-line cez/liveness-timer-outside-owner -- A local awaited pause, not a run liveness bound.
      const timer = setTimeout(done, TOOL_SERVICE_READY_MS);
      signal.addEventListener('abort', done, { once: true });
      let set = this.waiters.get(key);
      if (!set) {
        set = new Set();
        this.waiters.set(key, set);
      }
      set.add(done);
    });
    return this.services.get(key) as T | undefined;
  }
}

export type ToolHost = {
  store: RunStore;
  dataDir: string;
  disposed(): boolean;
  registerWait(runId: string, request: SquawkWaitRequestInput, via: WaitVia, generation: string, signal?: AbortSignal): Promise<PrWaitEntry | TimerWaitEntry | TaskWaitEntry | RequestWaitEntry | ProcessWaitEntry | import('@open-mercato/cezar-contract/waits').PluginWaitEntry>;
  registerAsk(runId: string, request: SquawkAskRequest, generation: string, signal?: AbortSignal): Promise<{ waitId: string; cardId: string }>;
  cancelWait(runId: string, waitId: string, generation: string): { cancelled: true } | { cancelled: false; code: 'not_found' | 'already_resolved' | 'human_question' | 'blocking_card' };
  acceptDone(runId: string, generation: string, request: SquawkDoneRequest, signal?: AbortSignal): SquawkDoneAnswer;
  refuseSubagentDone(runId: string, generation: string, meta: AgentToolCallMeta): SquawkDoneAnswer | undefined;
  handleCardAction(runId: string, request: SquawkActionRequest, generation: string, signal?: AbortSignal): Promise<SquawkActionAnswer>;
  acceptReport(runId: string, request: TaskReport, generation: string, signal?: AbortSignal): Promise<SquawkReportAnswer>;
  awaitToolService<T = unknown>(key: string, signal: AbortSignal): Promise<T | undefined>;
};
export function squawkToolHandlers(runId: string, generation: string, host: ToolHost): SquawkToolHandlers {
  const listOpen = () => openWaitList(host.store.getRun(runId)?.waits ?? []);
  const thrownCode = (error: unknown) => error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const session: AgentToolSession = {
    runId,
    // Read on use: a session whose tools never ask for it never reads it.
    get dataDir() { return host.dataDir; },
    run: {
      read: () => host.store.getRun(runId),
      update: patch => host.store.updateRun(runId, patch),
      appendEvent: event => host.store.eventLog.appendEvent(runId, event),
    },
    disposed: () => host.disposed(),
    awaitToolService: (key, signal) => host.awaitToolService(key, signal),
  };
  const featureHandlers = registeredAgentTools().reduce<Partial<SquawkToolHandlers>>((handlers, tool) => {
    const feature = tool.sessionHandlers?.(session);
    return { ...handlers, ...feature, tools: { ...handlers.tools, ...feature?.tools } };
  }, {});
  return {
    registerWait: registrationToolHandler(runId, generation, host),
    ask: async (request, signal): Promise<SquawkAskAnswer> => {
      try {
        const opened = await host.registerAsk(runId, request, generation, signal);
        return { ok: true, wait_id: opened.waitId, card_id: opened.cardId, open_waits: listOpen() };
      } catch (error) {
        const code = askErrorCodeSchema.safeParse(thrownCode(error));
        if (!code.success) throw error;
        const openCards = error && typeof error === 'object' && 'openCards' in error && Array.isArray(error.openCards) ? { open_cards: error.openCards } : {};
        return { ok: false, code: code.data, message: error instanceof AskAttachmentRefusal ? error.message : askErrorMessage(code.data), open_waits: listOpen(), ...openCards };
      }
    },
    cancelWait: async ({ wait_id }) => {
      let outcome: { cancelled: true } | { cancelled: false; code: 'not_found' | 'already_resolved' | 'human_question' | 'blocking_card' };
      try { outcome = host.cancelWait(runId, wait_id, generation); }
      catch { return { cancelled: false, code: 'unavailable', message: waitErrorMessage('unavailable'), open_waits: listOpen() }; }
      if (outcome.cancelled) return { cancelled: true, wait_id, open_waits: listOpen() };
      return { cancelled: false, code: outcome.code, message: CANCEL_MESSAGES[outcome.code], open_waits: listOpen() } satisfies SquawkCancelWaitAnswer;
    },
    finishTurn: async (request, signal) => host.acceptDone(runId, generation, request, signal),
    refuseSubagentDone: meta => host.refuseSubagentDone(runId, generation, meta),
    action: async (request, signal) => host.handleCardAction(runId, request, generation, signal),
    report: async (request, signal) => host.acceptReport(runId, request, generation, signal),
    openAsksNotice: () => openHumanWaitsNotice(host.store.getRun(runId)),
    ...featureHandlers,
  };
}


export function toolSessionRefusal(run: RunRecord | undefined, state: ActiveRun | undefined, active: ActiveRun | undefined, generation: string, signal: AbortSignal | undefined, disposed: boolean) {
  if (disposed) return 'manager_disposed' as const;
  if (signal?.aborted) return 'capability_revoked' as const;
  if (!run) return 'run_missing' as const;
  if (!['running', 'waiting'].includes(run.status)) return 'run_not_running' as const;
  if (run.stopping) return 'run_stopping' as const;
  if (!state || active !== state) return 'session_replaced' as const;
  if (!state.liveSession.session?.open) return 'session_closed' as const;
  if (state.liveSession.cancelled) return 'run_cancelled' as const;
  if (state.liveSession.finishRequested) return 'finish_requested' as const;
  if (state.liveSession.ciGeneration !== generation) return 'generation_mismatch' as const;
  return undefined;
}


/** Provision the same capability and descriptor on every start, Continue and recovered launch. */
export async function provisionCiSession(
  context: RunModuleContext,
  facade: Pick<FacadeHost, 'active' | 'ciResources' | 'squawkToolHandlers'>,
  runId: string,
  state: ActiveRun,
  sessionEnv?: Readonly<Record<string, string>>,
  endSession?: () => void,
) {
  state.liveSession.revokeCiTools?.();
  state.liveSession.clearCiRevoker();
  state.liveSession.beginCiGeneration(randomUUID());
  state.waitIdentity.rotateCiTurn(randomUUID());
  const generation = state.liveSession.ciGeneration!;
  // hearsay-tools/cezarion#2397: a controller that cannot start throws `ToolsUnavailableError`,
  // which fails this launch; no session runs without the lifecycle tools.
  const controller = await facade.ciResources.controller();
  if (context.disposed() || state.liveSession.cancelled || facade.active.get(runId) !== state) return;
  const session = controller.provision(facade.squawkToolHandlers(runId, generation), sessionEnv);
  // Launch parts that end with the session (a Preview browser grant) revoke with its tools.
  const provisioned: CiToolSession = endSession ? { ...session, revoke: () => { session.revoke(); endSession(); } } : session;
  state.liveSession.installCiRevoker(provisioned.revoke);
  return provisioned;
}
