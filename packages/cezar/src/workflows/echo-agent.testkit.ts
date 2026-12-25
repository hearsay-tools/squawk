import type { AgentRunResult, AgentSession, ContentBlock, RunnerFactory } from '../core/agent-runner.ts';
import { fakeRunnerFactory } from '../core/fake-runner-factory.testkit.ts';
import { CLAUDE_SPEC_SUPPORT } from '../runners/claude/spec-support.ts';

/**
 * An agent inside the test process: it answers each prompt with one short turn. `heard` holds every
 * text it was sent, the opening prompts included. For a test that opens many projects and needs the
 * real recovery and session wiring, but not a provider's process or wire.
 */
export function echoAgent(): { readonly createRunner: RunnerFactory; readonly heard: string[] } {
  const heard: string[] = [];
  let sessions = 0;
  const createRunner = fakeRunnerFactory(async () => ({
    backend: 'claude', specSupport: CLAUDE_SPEC_SUPPORT, systemPromptOnResume: 'resent',
    run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }), interrupt: async () => {},
    startSession: ((spec, onEvent, options) => {
      const sessionId = spec.sessionId ?? `echo-${++sessions}`;
      let open = true;
      let turns = 0;
      let finish!: (result: AgentRunResult) => void;
      const result = new Promise<AgentRunResult>(resolve => { finish = resolve; });
      const end = (reason: 'cancelled' | 'end_turn') => {
        if (!open) return;
        open = false;
        onEvent?.({ type: 'done' });
        options?.onUiEvent?.({ type: 'session.ended', reason });
        finish({ text: 'Done.', toolCalls: [], tokensUsed: 0, sessionId });
      };
      // The caller holds the session before its first event, and a message is taken before its turn.
      const turn = (text: string, inputIds: readonly string[] = []) => {
        heard.push(text);
        setImmediate(() => {
          if (!open) return;
          const turnId = `turn-${++turns}`;
          options?.onUiEvent?.({ type: 'turn.started', turnId });
          if (inputIds.length) options?.onAgentInputConsumed?.(inputIds);
          onEvent?.({ type: 'text', text: 'Done.' });
          options?.onUiEvent?.({ type: 'item.completed', item: { kind: 'message', id: `message-${turns}`, role: 'assistant', text: 'Done.' } });
          options?.onUiEvent?.({ type: 'turn.completed', turnId, stopReason: 'end_turn' });
          onEvent?.({ type: 'turn-end' });
          if (options?.autoEndAfterFirstTurn) setImmediate(() => { if (options.shouldAutoEnd?.() ?? true) end('end_turn'); });
        });
      };
      setImmediate(() => {
        onEvent?.({ type: 'session', sessionId, resumed: Boolean(spec.resume) });
        options?.onUiEvent?.({ type: 'session.started', sessionId, backend: 'claude', cwd: spec.cwd });
      });
      turn(spec.userPrompt);
      return {
        result, get open() { return open; },
        sendMessage: content => { if (open) turn(textOf(content)); return open; },
        sendAgentMessage: (content, inputIds) => { if (!open) return false; turn(textOf(content), inputIds); return Promise.resolve(); },
        discardQueuedMessages: () => {}, holdsHumanInput: () => false,
        end: () => { end('end_turn'); }, interrupt: () => { end('cancelled'); },
      };
    }) satisfies StartSession,
  }));
  return { createRunner, heard };
}

type StartSession = (...args: Parameters<Awaited<ReturnType<RunnerFactory>>['startSession']>) => AgentSession;

const textOf = (content: ContentBlock[]) => content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
