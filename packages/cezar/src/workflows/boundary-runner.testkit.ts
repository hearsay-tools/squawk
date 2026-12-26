import { beforeEach } from 'vitest';
import type { AgentEvent, AgentRunResult, AgentSession } from '../core/agent-runner.ts';
import { CLAUDE_SPEC_SUPPORT } from '../runners/claude/spec-support.ts';
import type { UiEvent } from '../core/ui-events.ts';
import { runnerHook } from './run-fixture.testkit.ts';

/** A fixture-owned runner sends callbacks through the normal session wiring. No provider starts. */
export function useBoundaryRunner(log: string[] = []) {
  const sessions: AgentSession[] = [];
  let crash!: (error: Error) => void;
  let emitUi: (event: UiEvent) => void = () => { throw new Error('No live runner'); };
  let emitAgent: (event: AgentEvent) => void = () => { throw new Error('No live runner'); };
  beforeEach(() => {
    sessions.length = 0;
    runnerHook.runner = {
      backend: 'claude', specSupport: CLAUDE_SPEC_SUPPORT, systemPromptOnResume: 'resent',
      run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }), interrupt: async () => {},
      startSession(_spec, onEvent, options) {
        log.push('launch');
        let open = true;
        let finish!: (result: AgentRunResult) => void;
        const result = new Promise<AgentRunResult>((resolve, reject) => { finish = resolve; crash = error => { open = false; reject(error); }; });
        const close = () => { log.push('close'); open = false; finish({ text: 'Complete', toolCalls: [], tokensUsed: 0 }); };
        emitUi = event => options?.onUiEvent?.(event);
        emitAgent = event => onEvent?.(event);
        const session: AgentSession = { get open() { return open; }, result, end: close, interrupt: close,
          sendMessage: () => true, sendAgentMessage: async () => {}, discardQueuedMessages() {}, holdsHumanInput: () => false };
        sessions.push(session);
        queueMicrotask(() => onEvent?.({ type: 'session', sessionId: `boundary-order-${sessions.length}`, resumed: false }));
        return session;
      },
    };
  });
  return { sessions, crash: (error: Error) => crash(error), emitUi: (event: UiEvent) => emitUi(event), emitAgent: (event: AgentEvent) => emitAgent(event) };
}
