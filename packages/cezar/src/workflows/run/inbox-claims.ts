import { randomUUID } from 'node:crypto';
import { hasLiveInboxClaim } from '../../core/agent-input-queue.ts';
import type { InboxClaim } from '@open-mercato/cezar-contract/agent-input';
import type { RunLookup } from '../../runs/ports.ts';
import type { ActiveRun } from '../active-run.ts';
import { executionBlockedByRootFinish, historyDeletionPending, workerExecutionStopped } from './run-guards.ts';
import { isOpenQuestionAnswer } from './pending-question-answer.ts';
import { LivenessTimers } from './liveness-timers.ts';
import type { FacadeHost, RunModuleContext } from './types.ts';
import type { TaskExecutions } from './task-executions.ts';
import type { WakeAdmission } from './wake-admission.ts';
import type { InputDelivery } from './input-delivery.ts';
import type { RunLine } from './run-line.ts';

/** A wait wake is only a pointer. Only provider submission/opening prompts own delivery. */
export function providerOwnsInboxInput(
  store: RunLookup,
  active: ReadonlyMap<string, ActiveRun> | ((id: string) => ActiveRun | undefined),
  runId: string,
  id: string,
): boolean {
  const state = typeof active === 'function' ? active(runId) : active.get(runId);
  return !!state?.inputState.agentInputFlight?.inputIds.includes(id) || state?.inputState.openingAgentInputId === id ||
    !!state?.inputState.openingWake?.inputIds.includes(id) ||
    store.getRun(runId)?.continuationMessage?.agentInputId === id;
}

export type InboxClaimsFacade = Pick<FacadeHost, 'active' | 'reconcileWorkerWaits' | 'deliverConversationInput'>;

export interface InboxClaimsPeers {
  readonly workerExecutions: Pick<TaskExecutions, 'isStopped'>;
  readonly wakeAdmission: Pick<WakeAdmission, 'retireEmptyWake'>;
  readonly inputDelivery: Pick<InputDelivery, 'settleIdleBoundary'>;
  readonly line: Pick<RunLine, 'releaseSlot'>;
}

export class InboxClaims {
  constructor(
    private readonly context: RunModuleContext,
    private readonly facade: InboxClaimsFacade,
    private readonly peers: InboxClaimsPeers,
    private readonly timers = new LivenessTimers(),
  ) {}

  dispose(): void {
    this.timers.clearKind('inbox-claim');
  }

  /** A wait wake is only a pointer. Only provider submission/opening prompts own delivery. */
  providerOwnsInboxInput(runId: string, id: string): boolean {
    return providerOwnsInboxInput(this.context.store, this.facade.active, runId, id);
  }

  canClaimInboxInput(runId: string, id: string): boolean {
    const run = this.context.store.getRun(runId);
    const input = run?.agentInputs?.find(entry => entry.id === id);
    return !this.context.disposed() && !!run && ['queued', 'running', 'waiting'].includes(run.status) &&
      !historyDeletionPending(this.context.store, runId) && !executionBlockedByRootFinish(this.context.store, run) &&
      !workerExecutionStopped(this.context.store, runId, target => this.peers.workerExecutions.isStopped(target)) &&
      !!input && input.source === 'agent' && !!input.conversation && !input.deliveredAt &&
      !isOpenQuestionAnswer(this.context.store, runId, input) &&
      !hasLiveInboxClaim(input) && !this.providerOwnsInboxInput(runId, id);
  }

  /** The service supplies authorized, bounded IDs; claim and flight reservations are synchronous. */
  reserveInboxInputs(runId: string, generation: string, ids: readonly string[]): { receiptId: string; expiresAt: string; inputIds: string[] } | undefined {
    if (!ids.length || ids.some(id => !this.canClaimInboxInput(runId, id)) ||
      this.context.store.getRun(runId)?.agentInputs?.some(input => !input.deliveredAt && hasLiveInboxClaim(input))) return undefined;
    const claim: InboxClaim = { receiptId: randomUUID(), generation, expiresAt: new Date(Date.now() + 120_000).toISOString() };
    this.context.store.claimInboxInputs(runId, ids, claim);
    this.armInboxClaimExpiry(runId);
    return { receiptId: claim.receiptId, expiresAt: claim.expiresAt, inputIds: [...ids] };
  }

  acknowledgeInbox(runId: string, generation: string, receiptId: string): 'acknowledged' | 'already-acknowledged' {
    if (this.context.disposed() || this.context.store.getRun(runId)?.agentInputs?.some(input => input.inboxClaim?.receiptId === receiptId &&
      !input.deliveredAt && this.providerOwnsInboxInput(runId, input.id))) throw new Error('inbox receipt displaced');
    const result = this.context.store.ackInboxInputs(runId, receiptId, generation, new Date().toISOString());
    this.armInboxClaimExpiry(runId);
    this.facade.reconcileWorkerWaits();
    this.peers.wakeAdmission.retireEmptyWake(runId);
    this.facade.deliverConversationInput(runId);
    // A done the turn end kept behind this claim settles now that the input is read: the inbox
    // acknowledgement is the boundary's last owed input (hearsay-tools/cezarion#1620).
    const state = this.facade.active.get(runId);
    if (state?.liveSession.session?.open) this.peers.inputDelivery.settleIdleBoundary(runId, state, state.liveSession.session);
    this.peers.line.releaseSlot();
    return result;
  }

  releaseInbox(runId: string, generation: string, receiptId: string): 'released' {
    if (this.context.disposed()) throw new Error('inbox manager disposed');
    const result = this.context.store.releaseInboxInputs(runId, receiptId, generation);
    this.armInboxClaimExpiry(runId);
    this.facade.reconcileWorkerWaits();
    this.facade.deliverConversationInput(runId);
    this.peers.line.releaseSlot();
    return result;
  }

  /** Expiry is an independent wake source, including after the provider's last turn. */
  armInboxClaimExpiry(runId: string): void {
    this.timers.clear('inbox-claim', runId);
    if (this.context.disposed()) return;
    const deadlines = (this.context.store.getRun(runId)?.agentInputs ?? []).flatMap(input =>
      input.inboxClaim && !input.inboxClaim.acknowledgedAt ? [Date.parse(input.inboxClaim.expiresAt)] : []);
    if (!deadlines.length) return;
    let warned = false;
    const expire = () => {
      if (this.context.disposed() || !this.context.store.getRun(runId)) return;
      try {
        this.context.store.clearExpiredInboxClaims(runId, new Date().toISOString());
        this.facade.reconcileWorkerWaits();
        this.facade.deliverConversationInput(runId);
        this.armInboxClaimExpiry(runId);
        this.peers.line.releaseSlot();
      } catch {
        if (!warned) console.warn(`[hsq] inbox expiry checkpoint failed; retrying in 1 second`);
        warned = true;
        if (!this.context.disposed()) arm(1_000);
      }
    };
    const arm = (delay: number) => { this.timers.arm({ kind: 'inbox-claim', runId, delayMs: delay }, expire); };
    arm(Math.max(0, Math.min(...deadlines) - Date.now()));
  }
}
