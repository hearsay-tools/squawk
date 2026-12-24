import '../workers/boot.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationSendRequest } from '@open-mercato/cezar-contract/conversations';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { fixture } from './service.testkit.ts';

sealTestRunners();

describe('reply scope before direction guidance', () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { f = fixture(); });
  afterEach(async () => { await f.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  function ownReply(provisioned = true): ConversationSendRequest {
    const peer = f.store.createRun({ title: 'peer', task: 'peer', workflow: 'quick-task', runner: 'claude', steps: [] });
    if (provisioned) f.store.commitDelegation([{ id: peer.id, delegation: { role: 'root', permissions: [], receipts: [] } }]);
    const requestId = randomUUID();
    // Persist an outgoing request directly so an absent peer ledger stays absent.
    f.store.commitConversation(f.parent.id, { messages: [{ id: requestId, senderRunId: f.parent.id, recipientRunId: peer.id,
      // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
      kind: 'request', relationship: 'peer', text: 'Question', state: 'accepted', requestHash: 'a'.repeat(64),
      createdAt: new Date().toISOString(), deadline: new Date(Date.now() + 600_000).toISOString() }], outcomes: [] });
    return { id: randomUUID(), recipientRunId: peer.id, kind: 'reply', requestId, text: 'Answer', timeoutSeconds: 600 };
  }

  function snapshot(recipientId: string) {
    return structuredClone([f.store.getRun(f.parent.id), f.store.getRun(recipientId),
      f.store.eventLog.readEvents(f.parent.id), f.store.eventLog.readEvents(recipientId)]);
  }

  it('denies an unprovisioned peer ledger before offering own-request guidance', async () => {
    const reply = ownReply(false);
    const before = snapshot(reply.recipientRunId);
    await expect(f.service.reply(f.caller, reply)).rejects.toMatchObject({ code: 'denied_scope', message: 'Worker scope denied' });
    expect(snapshot(reply.recipientRunId)).toEqual(before);
  });

  it.each(['missing ledger', 'history deletion'] as const)('rechecks %s at the queue head before offering own-request guidance', async change => {
    const reply = ownReply();
    const pending = f.service.reply(f.caller, reply);
    // send queues its locked operation in a promise continuation. Change scope before it runs.
    if (change === 'missing ledger') setRunStatus(f.store, reply.recipientRunId, RUN_STATUS.queued, { delegation: undefined });
    else f.store.commitDelegation([{ id: reply.recipientRunId, delegation: { role: 'root', permissions: [], receipts: [], historyDeletion: 'pending' } }]);
    const before = snapshot(reply.recipientRunId);
    await expect(pending).rejects.toMatchObject({ code: 'denied_scope', message: 'Worker scope denied' });
    expect(snapshot(reply.recipientRunId)).toEqual(before);
  });

  it('keeps both executable commands for an authorized own-peer reply without writes', async () => {
    const reply = ownReply();
    const before = snapshot(reply.recipientRunId);
    const pending = f.service.reply(f.caller, reply);
    await expect(pending).rejects.toMatchObject({ code: 'incompatible_state',
      message: expect.stringContaining(`hsq message follow-up ${reply.recipientRunId} "<text>" --id <new-message-UUID> --request-id ${reply.requestId}`) });
    await expect(pending).rejects.toThrow(`hsq message request ${reply.recipientRunId} "<text>" --id <new-message-UUID>`);
    expect(snapshot(reply.recipientRunId)).toEqual(before);
  });

  async function spawnWorker() {
    const { workerId } = await f.service.spawn(f.caller, { task: 'work', baseline: 'parent-head', requestId: randomUUID() });
    setRunStatus(f.store, workerId, RUN_STATUS.running);
    return { id: workerId, caller: f.credentials.authenticate(f.credentials.issue('project', workerId, randomUUID()))! };
  }

  function makePeer(provisioned = true) {
    const run = f.store.createRun({ title: 'peer', task: 'peer', workflow: 'quick-task', runner: 'claude', steps: [] });
    setRunStatus(f.store, run.id, RUN_STATUS.running, provisioned ? { delegation: { role: 'root', permissions: [], receipts: [] } } : {});
    return { id: run.id, caller: f.credentials.authenticate(f.credentials.issue('project', run.id, randomUUID()))! };
  }

  it('explains reply, follow-up and progress --request-id targets in an authorized family conversation without writes', async () => {
    const w = await spawnWorker();
    // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
    const req = await f.service.send(f.caller, { id: randomUUID(), recipientRunId: w.id, kind: 'request', text: 'Question', timeoutSeconds: 600 });
    const follow = await f.service.followUp(f.caller, { id: randomUUID(), recipientRunId: w.id, kind: 'follow-up', requestId: req.message.id, text: 'Detail', timeoutSeconds: 600 });
    const rep = await f.service.reply(w.caller, { id: randomUUID(), recipientRunId: f.parent.id, kind: 'reply', requestId: req.message.id, text: 'Answer', timeoutSeconds: 600 });
    const lateRep = await f.service.reply(w.caller, { id: randomUUID(), recipientRunId: f.parent.id, kind: 'reply', requestId: req.message.id, text: 'Late answer', timeoutSeconds: 600 });
    const prog = await f.service.send(w.caller, { id: randomUUID(), recipientRunId: f.parent.id, kind: 'progress', text: 'Update', timeoutSeconds: 600 });
    setRunStatus(f.store, w.id, RUN_STATUS.review);
    const notDeliveredProg = await f.service.send(f.caller, { id: randomUUID(), recipientRunId: w.id, kind: 'progress', text: 'Held', timeoutSeconds: 600 });
    setRunStatus(f.store, w.id, RUN_STATUS.running);
    const before = snapshot(w.id);

    // Parent replying to worker's accepted reply names both the reply ID and original request ID.
    await expect(f.service.reply(f.caller, { id: randomUUID(), recipientRunId: w.id, kind: 'reply', requestId: rep.message.id, text: 'Ack', timeoutSeconds: 600 }))
      .rejects.toMatchObject({ code: 'incompatible_state', message: `Cannot reply to message ${rep.message.id}: it is a reply, not a request. Its original request ID is ${req.message.id}.` });
    // Worker replying to its own late reply gets the same diagnostic.
    await expect(f.service.reply(w.caller, { id: randomUUID(), recipientRunId: f.parent.id, kind: 'reply', requestId: lateRep.message.id, text: 'Again', timeoutSeconds: 600 }))
      .rejects.toMatchObject({ code: 'incompatible_state', message: `Cannot reply to message ${lateRep.message.id}: it is a reply, not a request. Its original request ID is ${req.message.id}.` });
    // Following up on a reply ID names the reply and original request ID.
    await expect(f.service.followUp(f.caller, { id: randomUUID(), recipientRunId: w.id, kind: 'follow-up', requestId: rep.message.id, text: 'More', timeoutSeconds: 600 }))
      .rejects.toMatchObject({ code: 'incompatible_state', message: `Cannot follow up on message ${rep.message.id}: it is a reply, not a request. Its original request ID is ${req.message.id}.` });
    // Replying to a follow-up ID names the follow-up and original request ID.
    await expect(f.service.reply(w.caller, { id: randomUUID(), recipientRunId: f.parent.id, kind: 'reply', requestId: follow.message.id, text: 'Ans', timeoutSeconds: 600 }))
      .rejects.toMatchObject({ code: 'incompatible_state', message: `Cannot reply to message ${follow.message.id}: it is a follow-up, not a request. Its original request ID is ${req.message.id}.` });
    // Replying to a progress ID (including continuation-required) names progress with no original request ID.
    await expect(f.service.reply(f.caller, { id: randomUUID(), recipientRunId: w.id, kind: 'reply', requestId: prog.message.id, text: 'Ack', timeoutSeconds: 600 }))
      .rejects.toMatchObject({ code: 'incompatible_state', message: `Cannot reply to message ${prog.message.id}: it is a progress, not a request.` });
    await expect(f.service.reply(f.caller, { id: randomUUID(), recipientRunId: w.id, kind: 'reply', requestId: notDeliveredProg.message.id, text: 'Ack', timeoutSeconds: 600 }))
      .rejects.toMatchObject({ code: 'incompatible_state', message: `Cannot reply to message ${notDeliveredProg.message.id}: it is a progress, not a request.` });
    expect(snapshot(w.id)).toEqual(before);
  });

  it('explains reply-to-reply in a peer conversation and still denies cross-scope or unprovisioned peers with denied_scope', async () => {
    const peerB = makePeer();
    const peerC = makePeer();
    const w1 = await spawnWorker();
    const w2 = await spawnWorker();

    // Peer A -> Peer B request, Peer B -> Peer A reply (both stored in A's ledger).
    // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
    const peerReq = await f.service.send(f.caller, { id: randomUUID(), recipientRunId: peerB.id, kind: 'request', text: 'Peer Q', timeoutSeconds: 600 });
    const peerRep = await f.service.reply(peerB.caller, { id: randomUUID(), recipientRunId: f.parent.id, kind: 'reply', requestId: peerReq.message.id, text: 'Peer A', timeoutSeconds: 600 });
    const beforePeer = snapshot(peerB.id);

    // Peer A replying to Peer B's reply (found in sender's ledger) names the reply and original request ID.
    await expect(f.service.reply(f.caller, { id: randomUUID(), recipientRunId: peerB.id, kind: 'reply', requestId: peerRep.message.id, text: 'Re', timeoutSeconds: 600 }))
      .rejects.toMatchObject({ code: 'incompatible_state', message: `Cannot reply to message ${peerRep.message.id}: it is a reply, not a request. Its original request ID is ${peerReq.message.id}.` });
    // Peer B replying or following up on its own reply (stored in peer A's ledger) gets the diagnostic.
    await expect(f.service.reply(peerB.caller, { id: randomUUID(), recipientRunId: f.parent.id, kind: 'reply', requestId: peerRep.message.id, text: 'Re', timeoutSeconds: 600 }))
      .rejects.toMatchObject({ code: 'incompatible_state', message: `Cannot reply to message ${peerRep.message.id}: it is a reply, not a request. Its original request ID is ${peerReq.message.id}.` });
    await expect(f.service.followUp(peerB.caller, { id: randomUUID(), recipientRunId: f.parent.id, kind: 'follow-up', requestId: peerRep.message.id, text: 'More', timeoutSeconds: 600 }))
      .rejects.toMatchObject({ code: 'incompatible_state', message: `Cannot follow up on message ${peerRep.message.id}: it is a reply, not a request. Its original request ID is ${peerReq.message.id}.` });
    expect(snapshot(peerB.id)).toEqual(beforePeer);

    // Cross-pair peer reply: A using A<->B's reply ID toward C must stay generic denied_scope.
    await expect(f.service.reply(f.caller, { id: randomUUID(), recipientRunId: peerC.id, kind: 'reply', requestId: peerRep.message.id, text: 'Leak?', timeoutSeconds: 600 }))
      .rejects.toMatchObject({ code: 'denied_scope', message: 'Worker scope denied' });

    // Cross-worker family reply: W1 using parent<->W2's reply ID (and parent using W2's reply ID toward W1) must stay generic denied_scope.
    // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
    const w2Req = await f.service.send(f.caller, { id: randomUUID(), recipientRunId: w2.id, kind: 'request', text: 'For W2', timeoutSeconds: 600 });
    const w2Rep = await f.service.reply(w2.caller, { id: randomUUID(), recipientRunId: f.parent.id, kind: 'reply', requestId: w2Req.message.id, text: 'From W2', timeoutSeconds: 600 });
    await expect(f.service.reply(w1.caller, { id: randomUUID(), recipientRunId: f.parent.id, kind: 'reply', requestId: w2Rep.message.id, text: 'Probe', timeoutSeconds: 600 }))
      .rejects.toMatchObject({ code: 'denied_scope', message: 'Worker scope denied' });
    await expect(f.service.reply(f.caller, { id: randomUUID(), recipientRunId: w1.id, kind: 'reply', requestId: w2Rep.message.id, text: 'Mismatch', timeoutSeconds: 600 }))
      .rejects.toMatchObject({ code: 'denied_scope', message: 'Worker scope denied' });
    // Unknown UUID must stay generic denied_scope.
    await expect(f.service.reply(w1.caller, { id: randomUUID(), recipientRunId: f.parent.id, kind: 'reply', requestId: randomUUID(), text: 'Unknown', timeoutSeconds: 600 }))
      .rejects.toMatchObject({ code: 'denied_scope', message: 'Worker scope denied' });

    // Scope order preserved: historyDeletion on peer B refuses with denied_scope before reply-to-reply guidance.
    f.store.commitDelegation([{ id: peerB.id, delegation: { role: 'root', permissions: [], receipts: [], historyDeletion: 'pending' } }]);
    await expect(f.service.reply(f.caller, { id: randomUUID(), recipientRunId: peerB.id, kind: 'reply', requestId: peerRep.message.id, text: 'Deleted', timeoutSeconds: 600 }))
      .rejects.toMatchObject({ code: 'denied_scope', message: 'Worker scope denied' });
  });
});
