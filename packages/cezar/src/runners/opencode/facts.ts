import type { RunnerFacts } from '@hearsay-tools/squawk/plugin';

/** What the OpenCode runner's wire can do (`RunnerFacts`). Data only: the adapter class and the
 *  definition read this value, so importing it loads no adapter. */
export const OPENCODE_FACTS = {
  shutdownDescendants: 'process-group',
  skillTriggerMidTurn: false, skillUnknownName: 'error', skillsSeenBySession: 'at-start',
  // childWork: a subtask's child-session parts nest under the subtask part (opencode-ui-mapper.ts).
  // hookEvents: OpenCode 1.18.35 runs plugin hooks in-process; its SSE wire carries no hook event.
  // nativePermission: a main-session permission.asked after session.idle means the server started
  // a run, and the runner reopens the turn for it; endWhenQuiet keeps a done session up for it
  // (opencode-server-runner.ts).
  // transport: opencode serve --hostname 127.0.0.1 --port N; HTTP requests and an SSE event stream.
  // humanPromptHold: sendAgentMessage refuses while pendingPromptRequests > 0, which drops only
  // when the prompt's HTTP request resolves (deliverPrompt, opencode-server-runner.ts).
  childWork: 'nested', hookEvents: 'none', nativePermission: 'after-turn', transport: 'http', humanPromptHold: 'acknowledgement',
  inputDelivery: {
    mode: 'steer', consumption: 'observable', acknowledgement: 'response', humanInputAtTurnEnd: 'always-held',
    via: 'prompt_async while busy; assistant message.updated parentID at consumption',
  },
  // missingSessionOnResume: a 404 on GET /session/{id} leads to POST /session (opencode-server-runner.ts).
  systemPromptOnResume: 'in-thread', missingSessionOnResume: 'replaced',
  nativeAsk: 'answerable', nativeSubagents: 'turn-held', nativeTimerTool: null, costReport: 'per-turn', sessionIdSource: 'native',
  claudeModelAliases: false,
  // A human prompt_async POST goes out after the ready promise, emitting a synthetic turn.started
  // on dispatch (after sendMessage returns) rather than from a native wire turn-start frame.
  turnStart: 'on-dispatch',
} as const satisfies RunnerFacts;
