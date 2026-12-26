import type { UiAskQuestion, UiEvent } from '@hearsay-tools/squawk/plugin';
import { AcpRpcError, type AcpAgentSession, type AcpInput, type AcpInputGate } from '@hearsay-tools/squawk/plugin/acp';
import { antigravityAnswer, antigravityQuestion } from './ask-question.ts';

/** Antigravity CLI 1.5.14 rejects a mid-turn session/prompt while the running prompt waits on a
 *  permission or question answer (hearsay-tools/squawk#4181). */
function isPermissionWaitSteerError(error: unknown): boolean {
  return error instanceof AcpRpcError && /waiting for a permission or question answer/i.test(error.message);
}

/** Keeps input back while the CLI waits on a permission or on the answer to its own question. */
export class AntigravityInputGate implements AcpInputGate {
  private kept: AcpInput[] = [];
  /** The last kept input written again. The next one waits until it settles. */
  private retry: AcpInput | undefined;
  /** `permissionResolutionCount` when each input was written. */
  private readonly resolutionsAtSend = new WeakMap<AcpInput, number>();
  /** The open ask_question call: its card's request id and question. The next prompt answers it. */
  private ask: { requestId: string; toolCallId: string; question: UiAskQuestion } | undefined;

  constructor(private readonly session: AcpAgentSession, private readonly uiEvent: (event: UiEvent) => void) {}

  get blocked(): boolean { return this.ask !== undefined; }
  private get retrying(): boolean { return this.retry !== undefined && !this.retry.settled; }
  private waiting(): AcpInput[] { return this.kept = this.kept.filter(input => !input.settled); }

  defer(input: AcpInput): boolean {
    const human = input.sender === 'user' && !input.answersQuestion;
    if (human && (this.session.acp.hasPendingPermission || this.waiting().length || this.retrying)) { this.kept.push(input); return true; }
    this.resolutionsAtSend.set(input, this.session.acp.permissionResolutionCount);
    return false;
  }

  refused(input: AcpInput, error: unknown): boolean {
    if (!isPermissionWaitSteerError(error)) return false;
    const retried = this.retry === input;
    if (retried) this.retry = undefined;
    if (!this.session.open || input.discarded) {
      if (input.sender === 'agent') return false;
      this.session.settleInput(input);
      return true;
    }
    if (retried) this.kept.unshift(input); else this.kept.push(input);
    const { acp } = this.session;
    const resolvedSinceSend = acp.permissionResolutionCount > (this.resolutionsAtSend.get(input) ?? 0);
    if (!acp.hasPendingPermission && !this.ask && (resolvedSinceSend || (!acp.promptOpen && !acp.agentWorking))) queueMicrotask(() => this.release());
    return true;
  }

  release(): void {
    const { session } = this;
    if (!session.open || this.retrying || this.ask || session.acp.hasPendingPermission) return;
    const next = this.waiting()[0];
    if (!next || (next.sender === 'agent' && session.awaitsHuman)) return;
    this.kept.shift();
    this.retry = next;
    this.resolutionsAtSend.set(next, session.acp.permissionResolutionCount);
    session.dispatch(next);
  }

  /** ask_question ends the prompt with the question as text; the next prompt is the answer. */
  observe(event: UiEvent): void {
    if ((event.type !== 'item.started' && event.type !== 'item.completed') || event.item.kind !== 'tool') return;
    const { item } = event;
    if (event.type === 'item.started') { if (item.name === 'ask_question') this.openAsk(item.id, item.input); return; }
    // Real `agy` emits `tool_call_update` with `status: 'completed'` as soon as `ask_question`
    // renders the question and before the human replies in the next prompt; only a failed or
    // declined `ask_question` closes the question without a human answer.
    if (item.id === this.ask?.toolCallId && item.status !== 'completed') { this.ask = undefined; this.release(); }
  }

  private openAsk(toolCallId: string, input: unknown): void {
    const question = antigravityQuestion(input);
    if (!question) return;
    // Prefix uses `question` rather than `ask` so `sk-<toolCallId>` never trips the OpenAI key
    // redaction pattern (`sk-[A-Za-z0-9-_]{20,}`) on real 19-digit CLI tool call IDs.
    this.ask = { requestId: `antigravity-question-${toolCallId}`, toolCallId, question };
    this.uiEvent({ type: 'ask.requested', requestId: this.ask.requestId, questions: [question] });
  }

  answer(requestId: string, text: string): boolean {
    const { ask } = this;
    if (!this.session.open || ask?.requestId !== requestId) return false;
    this.ask = undefined;
    return this.session.sendAnswer([{ type: 'text', text: antigravityAnswer(ask.question, text) }]);
  }
}
