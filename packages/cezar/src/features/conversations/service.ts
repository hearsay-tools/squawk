import { createHash } from 'node:crypto';
import type { AgentInput } from '@open-mercato/cezar-contract';
import {
  CONVERSATION_PAGE_MESSAGES,
  conversationCancelRequestSchema,
  conversationInspectRequestSchema,
  conversationSendEffectSchema,
  conversationSendRequestSchema,
  decodeConversationCursor,
  encodeConversationCursor,
  inboxReceiptRequestSchema,
  requestWaitRequestSchema,
  type ConversationCancelRequest,
  type ConversationInspectRequest,
  type ConversationInspectResult,
  type ConversationMessage,
  type ConversationSendRequest,
  type ConversationSendResult,
  type ConversationState,
  type InboxReceiptRequest,
  type InboxReceiptResult,
  type InboxReserveResult,
  type RequestOutcome,
  type RequestWaitRequest,
} from '@open-mercato/cezar-contract/conversations';
import {
  ownsDirectory,
  peerWaitRequestSchema,
  workerCancelWaitRequestSchema,
  type PeerWaitRequest,
  type WorkerCancelWaitRequest,
} from '@open-mercato/cezar-contract/delegation';
import { discoveryRequestSchema, type DiscoveredTasks } from '@open-mercato/cezar-contract/discovery';
import { latestSessionStep } from '@open-mercato/cezar-contract/run-predicates';
import { messagingAllowed } from '@open-mercato/cezar-contract/task-options';
import { isUsageLimitHold } from '@open-mercato/cezar-contract/usage-limit-hold';
import { peerWaitView } from '@open-mercato/cezar-contract/waits';
import { readAgentModelSettings } from '../../agent-config/models.ts';
import { buildChildEnv } from '../../core/agent-env.ts';
import { AGENT_MODELS_LOCKED_ERROR, agentModelsLocked } from '../../core/agent-model-policy.ts';
import { DelegationPolicyError, MessagingOffError } from '../../core/delegation-error.ts';
import { parseDelegationEffort } from '../../core/effort.ts';
import { boundWorkerAccountEnv, continuationDefStep, workerIdentity, workerStepIdentity } from '../../core/execution-identity.ts';
import { formatModelIdentity, normalizeModelForBackend } from '../../core/model-identity.ts';
import { modelConflictsWithRunner } from '../../core/model-presets.ts';
import { isAuthenticatedCaller, type Caller } from '../../core/session-credentials.ts';
import type { SessionProject } from '../../core/session-controller.ts';
import type { SessionRouteHost } from '../../core/session-route-registry.ts';
import { authorizeTaskCancelWait, requireWorkersAllowed } from '../../core/task-actor-policy.ts';
import { missingModelChoices } from '../../discovery/choices.ts';
import { commandText } from '../../home/command.ts';
import type { Home } from '../../home/home.ts';
import { assertConversationIdFree, ConversationIdInUseError } from '../../runs/conversation-identity.ts';
import { acceptedRequest } from '../../runs/conversation-ledger.ts';
import { FRESH_SESSION_NOTICE, freshWorkerSession } from '../../runs/delegation-state.ts';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import { conversationOf, familyRecordOf, grantsOf, historyDeleting, isFamilyRecord, supervisorIdOf } from '../../runs/task-rights.ts';
import type { RunManager } from '../../workflows/run.ts';
import { isUntouchedCancelledRun } from '../../workflows/run/run-guards.ts';
import { WAIT_KINDS } from '../../workflows/run/wait-kinds.ts';
import { verifySharedWorkspace } from '../../workspaces/shared-workspace-core.ts';
import { verifyResumableOwnedWorkspace } from '../../workspaces/workspace.ts';
import { assertReplyDirection, recordSupervisorContact, sendAdmission, sendInput, sendMessage, sendRequestContext, type ConversationPair } from './conversation-send.ts';
import {
  assertConversationCapacity,
  commitAccepted,
  inboxEntryIn,
  inboxSlotsUsed,
  orphanedPeerMessage,
  projectConversationEvents,
  reconcileConversationState,
  resolvePair,
  takesPart,
  withReplyOutcome,
  type InboxEntry,
} from './conversations.ts';
import { conversationCapacity } from './questions.ts';
import { discoverTasks } from './task-discovery.ts';

export type ConversationManager = Pick<RunManager,
  | 'acknowledgeInbox' | 'canClaimInboxInput' | 'cancelPeerWait' | 'cancelWorkerWait'
  | 'continueRun' | 'deliverConversationInput' | 'isActive' | 'reconcileWorkerWaits'
  | 'registerPeerWait' | 'registerRequestWait' | 'releaseInbox' | 'reserveInboxInputs'>;

export interface ConversationProject {
  readonly home: Home;
  readonly id: string;
  readonly root: string;
  readonly store: RunStore;
  readonly manager: ConversationManager;
}

function assertNewPeerSend(pair: ConversationPair, request: ConversationSendRequest): void {
  if (pair.relationship === 'peer' && request.kind !== 'reply' && !messagingAllowed(pair.sender)) {
    throw new MessagingOffError();
  }
}

async function assertResumableCoreWorkspace(repoRoot: string, run: RunRecord): Promise<void> {
  if (run.delegation?.role !== 'worker') throw new Error('Missing worker ownership');
  if (!ownsDirectory(run.delegation.workspace)) {
    await verifySharedWorkspace(repoRoot, run);
    return;
  }
  await verifyResumableOwnedWorkspace(repoRoot, run);
}

function defaultHost(projects: Map<string, ConversationProject>): SessionRouteHost {
  const queues = new Map<string, Promise<unknown>>();
  return {
    projectFor: id => projects.get(id) as unknown as SessionProject | undefined,
    serialized<T>(key: string, operation: () => Promise<T>): Promise<T> {
      const prior = queues.get(key) ?? Promise.resolve();
      const next = prior.catch(() => undefined).then(operation);
      const tracked = next.catch(() => undefined).finally(() => { if (queues.get(key) === tracked) queues.delete(key); });
      queues.set(key, tracked);
      return next;
    },
  };
}

/**
 * Bundled conversations service (`features/conversations/`).
 * Owns family/peer messaging, inbox reserve/ack/release, conversation history, request/peer waits,
 * request cancellation, and peer task discovery. Zero worker spawn/collect/destroy logic.
 */
export class ConversationsService {
  private readonly host: SessionRouteHost;
  private readonly localProjects = new Map<string, ConversationProject>();

  constructor(host?: SessionRouteHost) {
    this.host = host ?? defaultHost(this.localProjects);
  }

  /** Register a project for isolated unit tests that instantiate `ConversationsService` directly. */
  registerProject(project: ConversationProject): () => void {
    this.localProjects.set(project.id, project);
    return () => {
      if (this.localProjects.get(project.id) === project) this.localProjects.delete(project.id);
    };
  }

  private context(caller: Caller): ConversationProject {
    const project = isAuthenticatedCaller(caller) ? this.host.projectFor(caller.projectId) : undefined;
    if (!project) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    return project;
  }

  private conversationPair(caller: Caller, recipientRunId: string, send = false): ConversationPair {
    const project = this.context(caller);
    return { project, ...resolvePair(project.store.getRun(caller.runId), project.store.getRun(recipientRunId), id => project.store.getRun(id), send) };
  }

  private peerRecords(caller: Caller) {
    const project = this.context(caller);
    const self = project.store.getRun(caller.runId);
    if (!self || !grantsOf(self).message.includes('peer') || historyDeleting(self)) {
      throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    }
    return { project, self };
  }

  private ledgerFor(pair: ConversationPair, request: ConversationSendRequest): RunRecord {
    if (pair.relationship === 'family') return pair.root;
    const ledger = request.kind === 'reply' ? pair.recipient : pair.sender;
    if (!isFamilyRecord(ledger)) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    return ledger;
  }

  private currentConversation(project: ConversationProject, root: RunRecord): ConversationState {
    if (historyDeleting(root)) return conversationOf(root) ?? { messages: [], outcomes: [] };
    const state = reconcileConversationState(
      root,
      id => project.store.getRun(id),
      new Date().toISOString(),
      run => run.delegation?.role === 'worker'
        ? project.store.workerExecutions.readWorkerExecution(run.id)?.phase === 'complete'
        : !project.manager.isActive(run.id),
      id => project.store.isUnreadable(id),
    );
    if (state && state !== conversationOf(root)) project.store.commitConversation(root.id, state);
    else if (state) project.store.compactConversation(root.id);
    return conversationOf(project.store.getRun(root.id)) ?? state ?? { messages: [], outcomes: [] };
  }

  private conversationReceipt(project: ConversationProject, ledgerId: string, message: ConversationSendResult['message']): ConversationSendResult {
    const recipient = project.store.getRun(message.recipientRunId);
    const input = recipient?.agentInputs?.find(item => item.id === message.id);
    const outcome = project.store.conversations.findOutcome(ledgerId, message.requestId ?? message.id);
    const ledger = conversationOf(project.store.getRun(ledgerId)) ?? { messages: [], outcomes: [] };
    const delivery = input?.consumedAt ? 'consumed' : input?.deliveredAt ? 'delivered' : input ? 'queued' : 'not-delivered';
    return {
      message,
      delivery,
      ...(outcome ? { outcome } : {}),
      capacity: conversationCapacity(ledger, recipient ? inboxSlotsUsed(recipient) : undefined),
    };
  }

  private sentBefore(project: ConversationProject, root: RunRecord, id: string): ConversationMessage | undefined {
    this.currentConversation(project, root);
    return project.store.conversations.findMessage(root.id, id);
  }

  async discoverTasks(caller: Caller, value: { all?: boolean; offset?: number }): Promise<DiscoveredTasks> {
    const project = this.context(caller);
    const parsed = discoveryRequestSchema.parse({ kind: 'tasks', ...value });
    if (parsed.kind !== 'tasks') throw new DelegationPolicyError('invalid_input', 'Expected tasks discovery');
    return discoverTasks(project.store, caller.runId, parsed);
  }

  async send(caller: Caller, value: ConversationSendRequest): Promise<ConversationSendResult> {
    const request = conversationSendRequestSchema.parse(value);
    const initial = this.conversationPair(caller, request.recipientRunId, true);
    return this.host.serialized(`conversation:${initial.project.id}:${this.ledgerFor(initial, request).id}`, async () => {
      if (request.resume) await this.assertResumableWorkspace(caller, request);
      const resumeOverrides = request.resume ? await this.resolveResumeOverrides(caller, request) : undefined;
      return this.sendLocked(caller, request, resumeOverrides);
    });
  }

  private async assertResumableWorkspace(caller: Caller, request: ConversationSendRequest): Promise<void> {
    const pair = this.conversationPair(caller, request.recipientRunId, true);
    const { project, recipient } = pair;
    if (this.sentBefore(project, this.ledgerFor(pair, request), request.id)) return;
    if (recipient.delegation?.role !== 'worker' || recipient.delegation.destroy || (!freshWorkerSession(recipient) && recipient.status !== 'cancelled')) return;
    if (['queued', 'running', 'waiting'].includes(recipient.status) && !isUsageLimitHold(recipient)) return;
    try {
      await assertResumableCoreWorkspace(project.root, recipient);
    } catch (error) {
      throw new DelegationPolicyError('incompatible_state', `Worker worktree or branch is gone (${error instanceof Error ? error.message : String(error)}); --resume cannot restart it. Spawn a new worker with the follow-up instruction`);
    }
  }

  private async resolveResumeOverrides(caller: Caller, request: ConversationSendRequest): Promise<{ model?: string; effort?: string } | undefined> {
    if (request.model === undefined && request.effort === undefined) return undefined;
    const pair = this.conversationPair(caller, request.recipientRunId, true);
    const { project, recipient } = pair;
    const root = this.ledgerFor(pair, request);
    if (this.sentBefore(project, root, request.id)) return undefined;
    this.assertSendScope(pair, request);
    sendAdmission(pair, request);
    const effortPin = parseDelegationEffort(request.effort);
    if (agentModelsLocked(project.root, process.env, project.home) && (request.model !== undefined || effortPin !== undefined)) {
      throw new DelegationPolicyError('invalid_input', AGENT_MODELS_LOCKED_ERROR);
    }
    const model = request.model === undefined ? undefined : await this.validateResumeModel(project, recipient, request.model);
    return { ...(model === undefined ? {} : { model }), ...(request.effort === undefined ? {} : { effort: effortPin ?? '' }) };
  }

  private resumeStepTarget(project: ConversationProject, recipient: RunRecord) {
    const untouched = isUntouchedCancelledRun(recipient);
    const sessionId = latestSessionStep(recipient.steps)?.sessionId;
    const stepId = continuationDefStep(project.store, recipient, sessionId, untouched)?.id;
    try {
      const identity = workerIdentity(project.store, project.root, recipient.id, stepId, project.home);
      const stepIdentity = identity ? (stepId === undefined ? identity : workerStepIdentity(identity, stepId)) : undefined;
      const runner = stepIdentity?.account.provider ?? recipient.runner;
      if (!runner) throw new DelegationPolicyError('incompatible_state', 'Worker runner identity is unavailable');
      const baseEnv = buildChildEnv({ backend: runner });
      const env = stepIdentity ? { ...baseEnv, ...boundWorkerAccountEnv(stepIdentity.account, baseEnv) } : baseEnv;
      return { runner, profileId: stepIdentity?.account.profileId ?? recipient.agentProfile ?? 'default', env };
    } catch (error) {
      if (error instanceof DelegationPolicyError) throw error;
      throw new DelegationPolicyError('incompatible_state', error instanceof Error ? error.message : 'Worker execution identity is unavailable');
    }
  }

  private async validateResumeModel(project: ConversationProject, recipient: RunRecord, requested: string): Promise<string> {
    const { runner, profileId, env } = this.resumeStepTarget(project, recipient);
    const native = await readAgentModelSettings(runner, project.root, env);
    let normalized;
    try { normalized = normalizeModelForBackend(runner, requested, { configuredProvider: native.provider }); }
    catch (error) { throw new DelegationPolicyError('invalid_input', error instanceof Error ? error.message : 'Invalid model'); }
    if (modelConflictsWithRunner(requested, runner)) {
      throw new DelegationPolicyError('invalid_input', `Model "${requested}" is incompatible with ${runner}`);
    }
    const discovery = this.host.discovery?.();
    // The host catalog says nothing authoritative about a different named account.
    if (discovery && profileId === 'default') {
      const modelChoices = await missingModelChoices(
        discovery,
        runner,
        requested,
        normalized?.backendModel,
        normalized ? formatModelIdentity(normalized.identity) : undefined,
      );
      if (modelChoices) {
        throw new DelegationPolicyError('invalid_input', `Model "${requested}" is not available for ${runner}`, modelChoices);
      }
    }
    return normalized?.backendModel ?? requested;
  }

  private sendLocked(caller: Caller, request: ConversationSendRequest, resumeOverrides?: { model?: string; effort?: string }): ConversationSendResult {
    const pair = this.conversationPair(caller, request.recipientRunId, true);
    const { project, sender, recipient } = pair;
    const root = this.ledgerFor(pair, request);
    this.assertSendScope(pair, request);
    const ledger = project.store.conversations;
    if (pair.relationship === 'peer') assertReplyDirection(ledger, sender.id, request, sender, recipient);
    const requestHash = createHash('sha256').update(JSON.stringify({ senderRunId: sender.id, ...request })).digest('hex');
    const state = this.currentConversation(project, root);
    const existing = ledger.findMessage(root.id, request.id);
    if (existing) return this.retrySend(pair, root, existing, requestHash);
    assertNewPeerSend(pair, request);
    const { original, settled } = sendRequestContext(ledger, root.id, request, sender, recipient);
    const now = new Date().toISOString();
    const { destroyed, resumable, resume, instruction } = sendAdmission(pair, request);
    if (resume) requireWorkersAllowed(root);
    const message = sendMessage(pair, request, requestHash, now, settled, { destroyed, resumable, resume, instruction });
    const enqueue = !destroyed && (!resumable || resume);
    const answering = request.kind === 'reply' && !settled && !!original?.question;
    if (answering && !enqueue) {
      throw new DelegationPolicyError('incompatible_state', 'The worker can no longer receive this answer; its question goes back to the human');
    }
    assertConversationCapacity(state, pair, request.kind, enqueue, request.kind === 'reply' && !settled, answering);
    const replied = withReplyOutcome(ledger, root.id, state, request, settled, now);
    const input = sendInput(pair, root, message, requestHash, now);
    const next = { messages: [...replied.messages, message], outcomes: replied.outcomes };
    this.commitSend(pair, root, next, input, resume, enqueue, resumeOverrides);
    try {
      projectConversationEvents(project.store, project.store.getRun(root.id)!);
      if (enqueue) recordSupervisorContact(pair, message.id, message.createdAt);
      project.manager.reconcileWorkerWaits();
      if (enqueue) project.manager.deliverConversationInput(recipient.id);
    } catch {
      // The ledger and input already committed. Preserve their receipt; an exact retry repairs delivery.
    }
    return {
      ...this.conversationReceipt(project, root.id, message),
      effect: enqueue ? conversationSendEffectSchema.enum.applied : conversationSendEffectSchema.enum.refused,
    };
  }

  private assertSendScope(pair: ConversationPair, request: ConversationSendRequest): void {
    const { project } = pair;
    if (request.resume && !(pair.relationship === 'family' && pair.relation === 'supervised')) {
      throw new DelegationPolicyError('denied_scope', 'Only an active parent may use --resume for its owned worker');
    }
    if (project.store.redaction.containsSessionSecret(JSON.stringify(request))) {
      throw new DelegationPolicyError('invalid_input', 'Credentials cannot be included in delegated input');
    }
  }

  private retrySend(pair: ConversationPair, root: RunRecord, existing: ConversationMessage, requestHash: string): ConversationSendResult {
    const { project, recipient } = pair;
    if (existing.requestHash !== requestHash) throw new DelegationPolicyError('invalid_input', 'Message ID payload conflict');
    try {
      projectConversationEvents(project.store, project.store.getRun(root.id)!);
      if (existing.state === 'accepted' || existing.state === 'late') recordSupervisorContact(pair, existing.id, existing.createdAt);
      project.manager.reconcileWorkerWaits();
      if (recipient.agentInputs?.some(input => input.id === existing.id && !input.deliveredAt)) {
        project.manager.deliverConversationInput(recipient.id);
      }
    } catch {
      // Repair cannot revoke the stored receipt or turn an exact retry into a new send.
    }
    return { ...this.conversationReceipt(project, root.id, existing), effect: conversationSendEffectSchema.enum.unchanged };
  }

  private commitSend(
    pair: ConversationPair,
    root: RunRecord,
    next: ConversationState,
    input: AgentInput,
    resume: boolean,
    enqueue: boolean,
    resumeOverrides?: { model?: string; effort?: string },
  ): void {
    const { project, recipient, relationship } = pair;
    const peer = relationship === 'peer';
    if (resume) {
      try {
        assertConversationIdFree(root, input, project.store.conversations, id => project.store.getRun(id), (runId, id) => project.store.eventLog.hasProjection(runId, id));
      } catch (error) {
        if (error instanceof ConversationIdInUseError) throw new DelegationPolicyError('invalid_input', error.message);
        throw error;
      }
      const fresh = freshWorkerSession(recipient) ? `${FRESH_SESSION_NOTICE}\n` : '';
      const result = project.manager.continueRun(recipient.id, {
        text: `Your parent resumed this worker with a new instruction.\n${fresh}Agent conversation ${JSON.stringify({ id: input.id, ...input.conversation })}\n${input.text}`,
        ...(resumeOverrides?.model === undefined ? {} : { model: resumeOverrides.model }),
        ...(resumeOverrides?.effort === undefined ? {} : { effort: resumeOverrides.effort }),
      }, true, { rootId: root.id, state: next, input });
      if (!result.ok) {
        throw new DelegationPolicyError('incompatible_state', `Worker was not resumed: ${result.error}. No message was accepted; ${result.next ?? 'resolve this condition and retry the same command'}`);
      }
    } else {
      commitAccepted(project.store, root.id, next, enqueue ? input : undefined, peer && !recipient.delegation);
    }
  }

  async followUp(caller: Caller, value: ConversationSendRequest): Promise<ConversationSendResult> {
    if (value.kind !== 'follow-up') throw new DelegationPolicyError('invalid_input', 'Expected follow-up');
    return this.send(caller, value);
  }

  async reply(caller: Caller, value: ConversationSendRequest): Promise<ConversationSendResult> {
    if (value.kind !== 'reply') throw new DelegationPolicyError('invalid_input', 'Expected reply');
    return this.send(caller, value);
  }

  async conversation(caller: Caller, value: ConversationInspectRequest): Promise<ConversationInspectResult> {
    const request = conversationInspectRequestSchema.parse(value);
    const { project, ledgers, self, other } = this.historyLedgers(caller, request.recipientRunId);
    for (const ledger of ledgers) {
      this.currentConversation(project, ledger);
      projectConversationEvents(project.store, project.store.getRun(ledger.id) ?? ledger);
    }
    const before = request.before === undefined ? undefined : decodeConversationCursor(request.before);
    const { messages, outcomes, older } = project.store.conversations.page(ledgers.map(ledger => ledger.id), [self, other], before, CONVERSATION_PAGE_MESSAGES);
    const inputs = project.store.getRun(caller.runId)?.agentInputs ?? [];
    const unread = messages.some(message => message.recipientRunId === caller.runId &&
      inputs.some(input => input.id === message.id && !input.deliveredAt));
    return {
      messages,
      outcomes,
      ...(older ? { nextBefore: encodeConversationCursor(messages[0]!) } : {}),
      ...(unread ? { hint: commandText('This history includes unread messages. Run cez message inbox to receive and mark them delivered. Inbox will show them again intentionally; after acknowledgement, Squawk will not queue them again for normal end-of-turn delivery.') } : {}),
    };
  }

  private historyLedgers(caller: Caller, otherId: string): { project: ConversationProject; ledgers: RunRecord[]; self: string; other: string } {
    let pair: ConversationPair | undefined;
    try { pair = this.conversationPair(caller, otherId); } catch (error) {
      if (!(error instanceof DelegationPolicyError) || error.code !== 'denied_scope') throw error;
    }
    if (pair?.relationship === 'family') return { project: pair.project, ledgers: [pair.root], self: caller.runId, other: otherId };
    const { project, self } = this.peerRecords(caller);
    const other = project.store.getRun(otherId);
    if (!pair && !takesPart(project.store.conversations, self, otherId)) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    return { project, ledgers: [self, ...(isFamilyRecord(other) ? [other] : [])], self: self.id, other: otherId };
  }

  async inbox(caller: Caller): Promise<InboxReserveResult> {
    const project = this.context(caller);
    const run = project.store.getRun(caller.runId);
    if (!run || !grantsOf(run).message.length) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    const selected: InboxEntry[] = [];
    let characters = 0;
    const reconciled = new Set<string>();
    const reconciledLedger = (ledger: RunRecord) => {
      if (!reconciled.has(ledger.id)) { this.currentConversation(project, ledger); reconciled.add(ledger.id); }
      return ledger.id;
    };
    for (const input of run.agentInputs ?? []) {
      if (!input.conversation || input.conversation.recipientRunId !== run.id || !project.manager.canClaimInboxInput(run.id, input.id)) continue;
      const found = input.conversation.relationship === 'peer'
        ? this.peerInboxEntry(project, run, input, reconciledLedger)
        : this.familyInboxEntry(caller, run, input, reconciledLedger);
      if (!found) continue;
      if (selected.length >= 32 || (selected.length > 0 && characters + found.message.text.length > 100_000)) break;
      characters += found.message.text.length;
      selected.push(found);
    }
    if (!selected.length) return { messages: [], outcomes: [] };
    const receipt = project.manager.reserveInboxInputs(run.id, caller.generation, selected.map(entry => entry.message.id));
    if (!receipt) return { messages: [], outcomes: [] };
    const claimed = new Set(receipt.inputIds);
    const returned = selected.filter(entry => claimed.has(entry.message.id));
    if (!returned.length) throw new DelegationPolicyError('incompatible_state', 'Inbox claim returned no messages');
    const outcomes = [...new Map(returned.flatMap(entry => entry.outcome ? [[entry.outcome.requestId, entry.outcome] as const] : [])).values()];
    return { messages: returned.map(entry => entry.message), outcomes, receiptId: receipt.receiptId, expiresAt: receipt.expiresAt };
  }

  private peerInboxEntry(project: ConversationProject, run: RunRecord, input: AgentInput, reconciledLedger: (ledger: RunRecord) => string): InboxEntry | undefined {
    if (!grantsOf(run).message.includes('peer')) return undefined;
    const ledger = project.store.getRun(input.parentRunId);
    if (!ledger) { const message = orphanedPeerMessage(input); return message && { message }; }
    return isFamilyRecord(ledger) ? inboxEntryIn(project.store.conversations, reconciledLedger(ledger), input, run.id) : undefined;
  }

  private familyInboxEntry(caller: Caller, run: RunRecord, input: AgentInput, reconciledLedger: (ledger: RunRecord) => string): InboxEntry | undefined {
    let pair: ConversationPair;
    try { pair = this.conversationPair(caller, input.conversation!.senderRunId); } catch (error) {
      if (error instanceof DelegationPolicyError && error.code === 'denied_scope') return undefined;
      throw error;
    }
    return pair.relationship === 'family' ? inboxEntryIn(pair.project.store.conversations, reconciledLedger(pair.root), input, run.id) : undefined;
  }

  private inboxReceipt(caller: Caller, value: InboxReceiptRequest) {
    const { receiptId } = inboxReceiptRequestSchema.parse(value);
    const project = this.context(caller);
    const run = project.store.getRun(caller.runId);
    const members = run?.agentInputs?.filter(input => input.inboxClaim?.receiptId === receiptId && input.inboxClaim.generation === caller.generation) ?? [];
    if (!members.length || members.some(input => !input.conversation || input.conversation.recipientRunId !== caller.runId)) {
      throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    }
    for (const input of members) {
      if (input.conversation!.relationship === 'peer') this.peerRecords(caller);
      else this.conversationPair(caller, input.conversation!.senderRunId);
    }
    return { project, receiptId };
  }

  async ackInbox(caller: Caller, value: InboxReceiptRequest): Promise<InboxReceiptResult> {
    const { project, receiptId } = this.inboxReceipt(caller, value);
    try { return { receiptId, status: project.manager.acknowledgeInbox(caller.runId, caller.generation, receiptId) }; }
    catch { throw new DelegationPolicyError('incompatible_state', 'Inbox acknowledgement failed; retry the same receipt while it remains live'); }
  }

  async releaseInbox(caller: Caller, value: InboxReceiptRequest): Promise<InboxReceiptResult> {
    const { project, receiptId } = this.inboxReceipt(caller, value);
    try { return { receiptId, status: project.manager.releaseInbox(caller.runId, caller.generation, receiptId) }; }
    catch { throw new DelegationPolicyError('incompatible_state', 'Inbox release failed'); }
  }

  private ownRequest(caller: Caller, requestId: string): { project: ConversationProject; root: RunRecord; message: ConversationMessage } {
    const project = this.context(caller);
    const sender = project.store.getRun(caller.runId);
    const root = familyRecordOf(sender, id => project.store.getRun(id));
    const found = isFamilyRecord(root) ? acceptedRequest(project.store.conversations.findMessage(root.id, requestId)) : undefined;
    const message = found?.senderRunId === caller.runId ? found : undefined;
    if (!message) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    if (message.relationship === 'peer') return { ...this.peerRecords(caller), root: root!, message };
    const pair = this.conversationPair(caller, message.recipientRunId);
    if (pair.relationship !== 'family') throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    return { project: pair.project, root: pair.root, message };
  }

  async cancelRequest(caller: Caller, value: ConversationCancelRequest): Promise<RequestOutcome> {
    const { requestId } = conversationCancelRequestSchema.parse(value);
    const { project, root } = this.ownRequest(caller, requestId);
    const state = this.currentConversation(project, root);
    const existing = project.store.conversations.findOutcome(root.id, requestId);
    if (existing) {
      projectConversationEvents(project.store, project.store.getRun(root.id)!);
      project.manager.reconcileWorkerWaits();
      return existing;
    }
    const outcome: RequestOutcome = { requestId, status: 'cancelled', observedAt: new Date().toISOString() };
    project.store.commitConversation(root.id, { ...state, outcomes: [...state.outcomes, outcome] });
    projectConversationEvents(project.store, project.store.getRun(root.id)!);
    project.manager.reconcileWorkerWaits();
    return outcome;
  }

  async waitRequests(caller: Caller, value: RequestWaitRequest) {
    const request = requestWaitRequestSchema.parse(value);
    for (const id of request.requestIds) this.ownRequest(caller, id);
    const project = this.context(caller);
    const wait = project.manager.registerRequestWait(caller.runId, request);
    return {
      wait,
      instruction: `Wait ${wait.id} registered until ${wait.deadline}. End your turn now to release capacity. Squawk resumes you when ${wait.mode === 'all' ? 'every selected request settles' : 'a selected request settles'} or at the deadline. Messages also wake you and keep this wait open; end your turn to keep waiting. Your other waits stay open beside it.`,
    };
  }

  async waitPeers(caller: Caller, value: PeerWaitRequest) {
    const request = peerWaitRequestSchema.parse(value);
    const project = this.context(caller);
    const wait = project.manager.registerPeerWait(caller.runId, request, 'cez-message-wait');
    return {
      wait: peerWaitView(wait),
      instruction: `Wait ${wait.id} registered until ${wait.deadline}. End your turn now to release capacity. Squawk resumes you when a selected task messages you or settles, or at the deadline. Human and worker messages also wake you and keep this wait open; end your turn to keep waiting. Your other waits stay open beside it.`,
    };
  }

  async cancelWait(caller: Caller, value: WorkerCancelWaitRequest) {
    const { waitId } = workerCancelWaitRequestSchema.parse(value);
    const project = this.context(caller);
    const sender = project.store.getRun(caller.runId);
    const entries = [...sender?.waits ?? [], ...sender?.lastWaits ?? []];
    const supervisorId = supervisorIdOf(sender);
    const requestWait = supervisorId === undefined ? undefined : (WAIT_KINDS.request?.select(entries) ?? []).find(entry => entry.id === waitId);
    const requestIds = requestWait?.requestIds ?? [];
    if (supervisorId !== undefined) this.conversationPair(caller, supervisorId);
    for (const requestId of requestIds) this.ownRequest(caller, requestId);
    if (!requestIds.length) authorizeTaskCancelWait(caller, sender, project.id);
    if ((WAIT_KINDS.task?.select(entries) ?? []).some(entry => entry.id === waitId && entry.relation === 'peer')) {
      return { wait: peerWaitView(project.manager.cancelPeerWait(caller.runId, waitId)) };
    }
    return { wait: project.manager.cancelWorkerWait(caller.runId, waitId) };
  }
}
