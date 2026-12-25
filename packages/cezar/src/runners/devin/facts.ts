import type { RunnerFacts } from '@hearsay-tools/squawk/plugin';

// Live Devin CLI 3000.18.13 probes over `devin acp --process-model in-process`.
// transport: stdio JSON-RPC 2.0 (ACP v1, protocolVersion 1).
// sessionIdSource: session/new mints its own slug id (e.g. `steady-palladium`).
// missingSessionOnResume: session/load on an unknown session id fails, and DevinSession opens a
// fresh session in its place with resumeFallbackSystemPrompt.
// systemPromptOnResume: Devin stores conversation history in SQLite; DevinSession prepends
// spec.systemPrompt to the opening turn on both fresh and resumed sessions.
// nativePermission: ACP session/request_permission arrives inside the running turn.
// nativeAsk: Devin ACP uses squawk_ask over the HTTP MCP bridge.
// hookEvents: hooks/cogs run inside Devin with no reported ACP hook frame.
export const DEVIN_FACTS = {
  shutdownDescendants: 'observed-tree',
  skillTriggerMidTurn: true,
  skillUnknownName: 'silent',
  skillsSeenBySession: 'live',
  transport: 'stdio',
  sessionIdSource: 'native',
  systemPromptOnResume: 'in-thread',
  missingSessionOnResume: 'replaced',
  inputDelivery: {
    mode: 'steer',
    consumption: 'unobservable',
    acknowledgement: 'response',
    humanInputAtTurnEnd: 'never-held',
    via: 'second session/prompt while busy',
  },
  nativePermission: 'in-turn',
  nativeAsk: 'none',
  nativeSubagents: 'unreported',
  childWork: 'none',
  hookEvents: 'none',
  humanPromptHold: 'acknowledgement',
  nativeTimerTool: null,
  costReport: 'per-turn',
  claudeModelAliases: false,
  turnStart: 'on-write',
} as const satisfies RunnerFacts;
