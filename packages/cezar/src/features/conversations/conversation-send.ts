import type { AgentInput, ConversationMessage, ConversationSendRequest, RequestOutcome } from '@hearsay-tools/squawk/plugin/contract';
import type { ConversationLedger } from '../../runs/ports.ts';
import { acceptedRequest } from '../../runs/conversation-ledger.ts';
import { MAX_CONVERSATION_REQUEST_SECONDS } from '@hearsay-tools/squawk/plugin/contract/conversations';
import { messagingAllowed } from '@hearsay-tools/squawk/plugin/contract/task-options';
import { isUsageLimitHold } from '@hearsay-tools/squawk/plugin/contract/usage-limit-hold';
import type { RunRecord } from '../../runs/store.ts';
import type { ConversationProject } from './service.ts';
import { finishing } from '../../runs/task-rights.ts';
import { notDeliveredInstruction, type ResolvedPair } from './conversations.ts';
import { DelegationPolicyError } from '../../core/delegation-error.ts';

export type ConversationPair = { project: ConversationProject } & ResolvedPair;

function inConversationPair(message: ConversationMessage, sender: RunRecord, recipient: RunRecord): boolean {
  return (message.senderRunId === sender.id && message.recipientRunId === recipient.id) ||
    (message.senderRunId === recipient.id && message.recipientRunId === sender.id);
}

function assertRequestTarget(found: ConversationMessage | undefined, request: ConversationSendRequest, sender: RunRecord, recipient: RunRecord): void {
  if (!found || !inConversationPair(found, sender, recipient)) return;
  // oxlint-disable-next-line cez/wait-kind-literal-outside-engine -- conversation message kind, not WaitKind
  if (found.kind === 'request') return;
  const originalHint = found.requestId ? ` Its original request ID is ${found.requestId}.` : '';
  const action = request.kind === 'reply' ? 'reply to' : 'follow up on';
  throw new DelegationPolicyError('incompatible_state',
    `Cannot ${action} message ${found.id}: it is a ${found.kind}, not a request.${originalHint}`);
}

function diagnosticTarget(ledger: ConversationLedger, found: ConversationMessage | undefined, request: ConversationSendRequest, alternateRootId?: string): ConversationMessage | undefined {
  return found ?? (request.requestId && alternateRootId ? ledger.findMessage(alternateRootId, request.requestId) : undefined);
}

/** The accepted request a reply or follow-up names, from root `rootId`'s ledger, and its outcome. */
export function sendRequestContext(ledger: ConversationLedger, rootId: string, request: ConversationSendRequest, sender: RunRecord, recipient: RunRecord, alternateRootId?: string) {
  const found = request.requestId ? ledger.findMessage(rootId, request.requestId) : undefined;
  assertReplyDirection(ledger, rootId, request, sender, recipient, found);
  assertRequestTarget(diagnosticTarget(ledger, found, request, alternateRootId), request, sender, recipient);
  const original = acceptedRequest(found);
  if (request.requestId && (!original || (request.kind === 'reply'
    ? original.recipientRunId !== sender.id || original.senderRunId !== recipient.id
    : original.senderRunId !== sender.id || original.recipientRunId !== recipient.id))) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
  const settled = request.requestId ? ledger.findOutcome(rootId, request.requestId) : undefined;
  // A worker's question has exactly one answer (hearsay-tools/cezarion#505): a second reply is refused, not recorded late.
  if (request.kind === 'reply' && settled && original?.question) throw new DelegationPolicyError('incompatible_state', 'This question was already answered');
  return { original, settled };
}
export function assertReplyDirection(ledger: ConversationLedger, rootId: string, request: ConversationSendRequest, sender: RunRecord, recipient: RunRecord,
  found: ConversationMessage | undefined = request.requestId ? ledger.findMessage(rootId, request.requestId) : undefined): void {
  if (request.kind !== 'reply' || !request.requestId) return;
  const original = acceptedRequest(found);
  if (original && original.senderRunId === sender.id && original.recipientRunId === recipient.id) throw new DelegationPolicyError('incompatible_state',
    `Cannot reply to your own request. Use hsq message follow-up ${recipient.id} "<text>" --id <new-message-UUID> --request-id ${original.id}; for a new request, use hsq message request ${recipient.id} "<text>" --id <new-message-UUID>.`);
  assertRequestTarget(found, request, sender, recipient);
}
function recipientNeedsResume(pair: ConversationPair, request: ConversationSendRequest): { closed: boolean; resumable: boolean } {
  const { recipient, relationship } = pair;
  const peer = relationship === 'peer';
  // A peer whose Finish is pending takes nothing more: Finish would settle it unread (spec § 5).
  // A peer that turned task messaging off takes no new message; a reply to its own request still lands (hearsay-tools/cezarion#2784).
  const closed = peer && request.kind !== 'reply' && !messagingAllowed(recipient);
  const held = relationship === 'family' && pair.relation === 'supervised' && isUsageLimitHold(recipient);
  const workerDestroying = recipient.delegation?.role === 'worker' && !!recipient.delegation.destroy;
  const resumable = closed || !['queued', 'running', 'waiting'].includes(recipient.status) || held || !!recipient.stopping || workerDestroying || (peer && finishing(recipient));
  return { closed, resumable };
}
export function sendAdmission(pair: ConversationPair, request: ConversationSendRequest) {
  const { recipient } = pair;
  const destroyed = recipient.delegation?.role === 'worker' && recipient.delegation.destroy?.phase === 'complete';
  const { closed, resumable } = recipientNeedsResume(pair, request);
  const resume = !!request.resume && resumable;
  // The extended bound belongs to a new continuation, not merely the flag.
  // Exact retries have already returned above, even if that continuation is now active.
  if (request.timeoutSeconds > MAX_CONVERSATION_REQUEST_SECONDS && !resume) {
    throw new DelegationPolicyError('incompatible_state', 'Extended request deadlines require resuming a settled or held worker; active workers accept 1–7200 seconds');
  }
  if ((request.model !== undefined || request.effort !== undefined) && !resume) {
    throw new DelegationPolicyError('incompatible_state', 'Model and effort overrides require resuming a settled or held worker; stop the active worker first');
  }
  assertSendResume(recipient, resume, destroyed);
  const instruction = destroyed ? 'Not delivered: this worker was destroyed. Spawn a new worker for further work.'
    : closed ? 'Not delivered: this task does not accept task messages.'
    : resumable && !resume ? notDeliveredInstruction(pair) : undefined;
  return { destroyed, resumable, resume, instruction };
}
/** A cancelled worker resumes like a settled one (hearsay-tools/squawk#3337); destroy is the permanent end. */
function assertSendResume(recipient: RunRecord, resume: boolean, destroyed: boolean): void {
  if (resume && (destroyed || recipient.delegation?.role !== 'worker' || recipient.delegation.destroy ||
    recipient.stopping)) throw new DelegationPolicyError('incompatible_state',
      `Worker is ${destroyed ? 'destroyed' : 'stopped or being destroyed'}; --resume cannot restart it. Spawn a new worker with the follow-up instruction`);
}
function messageCodes({ sender, recipient }: ConversationPair) {
  return {
    ...(sender.squawkCode ? { senderSquawkCode: sender.squawkCode } : {}),
    ...(recipient.squawkCode ? { recipientSquawkCode: recipient.squawkCode } : {}),
  };
}

export function sendMessage(pair: ConversationPair, request: ConversationSendRequest, requestHash: string, now: string,
  settled: RequestOutcome | undefined, admission: { destroyed: boolean; resumable: boolean; resume: boolean; instruction: string | undefined }): ConversationMessage {
  const { project, sender, recipient, relationship } = pair;
  const peer = relationship === 'peer';
  const { destroyed, resumable, resume, instruction } = admission;
  const message: ConversationMessage = { id: request.id, senderRunId: sender.id, recipientRunId: recipient.id,
    ...messageCodes(pair), kind: request.kind, ...(request.requestId ? { requestId: request.requestId } : {}), ...(peer ? { relationship } : {}),
    text: project.store.redaction.redactText(request.text), createdAt: now, requestHash,
    // oxlint-disable-next-line cez/wait-kind-literal-outside-engine -- conversation message kind, not WaitKind
    ...(request.kind === 'request' && !destroyed && (!resumable || resume) ? { deadline: new Date(Date.parse(now) + request.timeoutSeconds * 1000).toISOString() } : {}),
    ...(resume ? { resumed: true as const } : {}), ...(instruction ? { instruction } : {}),
    state: request.kind === 'reply' && settled ? 'late' : destroyed ? 'destroyed' : resumable && !resume ? 'continuation-required' : 'accepted' };
  return message;
}
export function sendInput(pair: ConversationPair, root: RunRecord, message: ConversationMessage, requestHash: string, now: string): AgentInput {
  const { sender, recipient, relationship } = pair;
  const peer = relationship === 'peer';
  // `parentRunId` keeps its name and holds the ledger owner (spec § 2, Message identity).
  const input = { id: message.id, source: 'agent' as const, parentRunId: root.id, text: message.text, createdAt: now,
    conversation: { ...messageCodes(pair), senderRunId: sender.id, recipientRunId: recipient.id, kind: message.kind, ...(message.requestId ? { requestId: message.requestId } : {}), ...(peer ? { relationship } : {}) },
    // A peer input outlives its sender's ledger: it keeps the message's identity for the recipient's inbox.
    ...(peer ? { requestHash, ...(message.deadline ? { deadline: message.deadline } : {}) } : {}) };
  return input;
}

/** Emit a lightweight `supervisor-contact` event on a supervised task when it messages its
 *  supervisor so core suppresses duplicate park notices without reading the conversation ledger
 *  (hearsay-tools/squawk#4780). */
export function recordSupervisorContact(pair: ConversationPair, messageId: string, sentAt: string): void {
  if (pair.relationship !== 'family' || pair.relation !== 'supervisor') return;
  const projectionId = `supervisor-contact:${messageId}`;
  if (pair.project.store.eventLog.hasProjection(pair.sender.id, projectionId)) return;
  pair.project.store.eventLog.appendEvent(pair.sender.id, {
    type: 'supervisor-contact',
    projectionId,
    supervisorRunId: pair.recipient.id,
    messageId,
    sentAt,
  });
}
