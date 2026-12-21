import '../features/conversations/boot.testkit.ts';
import { BUILT_IN_RUNNER_IDS } from './built-in-runner-ids.testkit.ts';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { AgentInput, ConversationMessage } from '@open-mercato/cezar-contract';
import { projectConversationEvents } from '../features/conversations/conversations.ts';
import { WORKER_FALLBACK_HEADER } from '../workflows/run.ts';
import { isNativeQuestionCard, questionCardOfAsk } from '../workflows/run/question-cards.ts';
import { conversationHeader, inputRequestDeadline } from '../runs/conversation-ledger.ts';
import { withOwnedInputRun } from './worker-parity.testkit.ts';
import { waitForProduct } from '../workflows/fixture-manager.testkit.ts';

// R6/R7 already pin native/portable answer routing and queue recovery. This
// integration adds the conversation-specific seam: durable structured identity
// survives projections/restart and reaches each real wire as attributed text.
// Beside an open question card (hearsay-tools/squawk#5226) the messages are delivered at once and
// the card stays answerable; a pending native question takes nothing until its answer's turn end,
// and a restart does not reopen it for them (hearsay-tools/cezarion#1235 phase 3a, § Messages beside
// a pending question). A restart converts a saved native ask into a question card (spec §7).
for (const backend of BUILT_IN_RUNNER_IDS) {
  it(`${backend} conversation correlation survives ask recovery without projection-driven delivery`, async () => {
    await withOwnedInputRun(backend, 'ask', async fixture => {
      const { runId, parentRunId } = fixture;
      let { store, manager } = fixture;
      manager.enqueueOwnedRun(runId);
      await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(event => event.type === 'ask.requested'));
      const ask = store.eventLog.readEvents(runId).find(event => event.type === 'ask.requested')!;
      const requestId = randomUUID();
      // The worker's question notifies its supervisor first (no conversation ledger entry).
      await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(event => event.type === 'supervisor-question-notified' && event.askSeq === ask.seq));
      const existing = (() => { const d = store.getRun(parentRunId)!.delegation!; return d.role === 'root' ? d.conversation ?? { messages: [], outcomes: [] } : { messages: [], outcomes: [] }; })();
      const messages: ConversationMessage[] = [...existing.messages];
      const inputs: AgentInput[] = [];
      for (const kind of ['request', 'follow-up'] as const) {
        const id = kind === 'request' ? requestId : randomUUID();
        const attribution = { senderRunId: parentRunId, recipientRunId: runId, kind,
          ...(kind === 'follow-up' ? { requestId } : {}) };
        const input: AgentInput = { id, source: agentInputSchema.shape.source.enum.agent, parentRunId,
          text: `mock:agent-echo conversation payload ${id}`, createdAt: new Date().toISOString(), conversation: attribution };
        inputs.push(input);
        messages.push({ id, ...attribution, text: input.text, createdAt: input.createdAt,
          requestHash: 'a'.repeat(64), state: 'accepted',
          ...(kind === 'request' ? { deadline: new Date(Date.now() + 600_000).toISOString() } : {}) });
        store.commitConversation(parentRunId, { messages: [...messages], outcomes: existing.outcomes }, { recipientRunId: runId, input });
      }
      const replay = () => {
        projectConversationEvents(store, store.getRun(parentRunId)!);
        manager.deliverConversationInput(runId);
      };
      replay(); replay();
      const question = () => questionCardOfAsk(store.getRun(runId), ask.seq);
      // Both native asks and squawk_ask open a question card (hearsay-tools/squawk#5226,
      // hearsay-tools/squawk#5233); a live native question card holds agent inputs until answered.
      const nativeAsk = () => {
        const card = question();
        return card?.phase === 'open' && isNativeQuestionCard(card);
      };
      const portable = !nativeAsk();
      if (portable) {
        await waitForProduct(manager, store, () => store.getRun(runId)?.agentInputs?.every(input => !!input.deliveredAt) === true);
        // The beside turn ends and parks for the question again before the restart.
        await waitForProduct(manager, store, () => inputs.every(input => store.eventLog.readEvents(runId).some(event => event.type === 'text' && String(event.text).includes(input.text))));
        await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
      }
      // Delivered beside a question card (one submission), held behind a native ask.
      const beforeAnswer = portable ? store.getRun(runId)!.agentInputs! : inputs;
      expect(beforeAnswer.map(({ deliveredAt: _d, consumedAt: _c, ...input }) => input)).toEqual(inputs);
      if (portable) expect(new Set(beforeAnswer.map(input => input.deliveredAt)).size).toBe(1);
      expect(store.getRun(runId)?.agentInputs).toEqual(beforeAnswer);
      // The question stays answerable either way.
      expect(portable ? question()?.phase === 'open' : nativeAsk()).toBe(true);
      expect(store.eventLog.readEvents(runId).filter(event => event.type === 'human-input-delivered')).toEqual([]);
      expect(store.eventLog.readEvents(runId).filter(event => event.type === 'user-message')).toEqual([]);

      ({ store, manager } = await fixture.restart());
      replay(); replay();
      expect(manager.continueRun(runId).ok).toBe(false);
      expect(store.getRun(runId)?.agentInputs).toEqual(beforeAnswer);
      expect(question()?.phase).toBe('open');
      expect(store.eventLog.readEvents(runId).filter(event => event.type === 'ask.requested')).toEqual([ask]);
      expect(store.eventLog.readEvents(runId).filter(event => event.type === 'human-input-delivered')).toEqual([]);

      // Supervisor answers the worker's pending ask through the shared answer seam.
      await fixture.answer('Vitest');
      expect(question()?.phase).toBe('submitted');
      await waitForProduct(manager, store, () => store.getRun(runId)?.agentInputs?.every(input => !!input.deliveredAt) === true);
      await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
      for (const input of inputs) {
        const echoed = store.eventLog.readEvents(runId).filter(event => event.type === 'text' && String(event.text).includes(input.text));
        expect(echoed).toHaveLength(1);
        expect(String(echoed[0]!.text)).toContain(conversationHeader(input, inputRequestDeadline(input, store.conversations)));
      }
      const checkpoints = store.getRun(runId)!.agentInputs;
      // The parent's two messages go in one submission; its reply is the card's answer, not a message.
      expect(new Set(checkpoints!.filter(entry => inputs.some(input => input.id === entry.id)).map(input => input.deliveredAt)).size).toBe(1);
      expect(store.eventLog.readEvents(runId).filter(event => event.type === 'text' &&
        inputs.every(input => String(event.text).includes(input.text)))).toHaveLength(1);
      replay(); replay();
      // A genuine human follow-up is a transport barrier after repeated replay:
      // no correlated turn should have been re-enqueued by observing the ledger.
      expect(manager.sendMessage(runId, [{ type: 'text', text: 'mock:agent-echo human barrier' }])).toBe(true);
      await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(event => event.type === 'text' && String(event.text).includes('human barrier')));
      await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
      expect(store.getRun(runId)?.agentInputs).toEqual(checkpoints);
      for (const input of inputs) {
        expect(store.eventLog.readEvents(runId).filter(event => event.type === 'text' && String(event.text).includes(input.text))).toHaveLength(1);
      }
      const projections = store.eventLog.readEvents(runId).filter(event => event.type === 'conversation-message' &&
        inputs.some(input => input.id === (event.message as ConversationMessage).id));
      // The worker's own ask notified its supervisor (hearsay-tools/squawk#4779); every other
      // notification is Squawk's idle fallback ask (hearsay-tools/cezarion#1301).
      const routing = store.eventLog.readEvents(runId).filter(event => event.type === 'supervisor-question-notified');
      const fallbackAsks = new Set(store.eventLog.readEvents(runId).filter(event => event.type === 'ask.requested' &&
        (event.questions as { header?: string }[])[0]?.header === WORKER_FALLBACK_HEADER).map(event => event.seq));
      expect(routing.filter(event => event.askSeq === ask.seq)).toHaveLength(1);
      expect(routing.every(event => event.askSeq === ask.seq || fallbackAsks.has(event.askSeq as number))).toBe(true);
      // One queued and one delivered projection per message; an observable harness adds
      // at most one consumed projection per message (#505).
      expect(projections.filter(event => event.delivery !== 'consumed')).toHaveLength(4);
      expect(projections.filter(event => event.delivery === 'consumed').length).toBeLessThanOrEqual(2);
      expect(new Set(projections.map(event => event.projectionId)).size).toBe(projections.length);
      // The parent's 'Vitest' answers the worker's own question; the barrier supersedes Squawk's
      // fallback one, which no human answers (hearsay-tools/cezarion#2410).
      expect(store.eventLog.readEvents(runId).filter(event => event.type === 'human-input-delivered' && event.askSeq === ask.seq)).toEqual([expect.objectContaining({ source: 'parent' })]);
      expect(store.eventLog.readEvents(runId).filter(event => event.type === 'user-message').map(event => event.text))
        .toEqual(['mock:agent-echo human barrier']);
    });
  }, 60_000);
}
