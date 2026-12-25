import { type RunnerMock, COMMON_MOCK_SCENARIOS, STDIO_ASK_MOCK_SCENARIOS } from '@hearsay-tools/squawk/plugin';

/** Why the A13 and A14 cells cannot run on this wire. */
const PROMPT_ACK_REASON = 'Claude acknowledges input with its own stdin write, so no prompt acknowledgement is outstanding at a turn end, and it refuses agent input only while its own agent write is pending.';

/** `dontAsk`, the default mode, sends no permission request. */
const ASKING_MODE = { HSQ_CLAUDE_PERMISSION_MODE: 'acceptEdits' };

/** The claude runner's native mock and its scenario adapter (the `mock` part). Data only. */
export const CLAUDE_MOCK = {
  askResumeCases: [{ kind: 'squawk_ask', scenario: 'ask-resume', answer: 'Library: Vitest' }],
  binEnv: 'HSQ_CLAUDE_BIN',
  script: 'mock-claude.mjs',
  approvalDecisions: [
    { pick: 'reject', echo: 'Approval response: {"reply":"reject"}' },
    { pick: 'allow once', echo: 'Approval response: {"reply":"once"}' },
    { pick: 'allow for this session', echo: 'Approval response: {"reply":"session"}' },
  ],
  malformedApprovalEcho: 'Approval refused as error:',
  scenarioEnv: {
    approval: ASKING_MODE, 'approval-resolved': ASKING_MODE, 'approval-turn-end': ASKING_MODE, 'approval-malformed': ASKING_MODE, 'permission-late': ASKING_MODE,
    // P8's Continue variant sends permission-late to a run started as cezar-done.
    'cezar-done': ASKING_MODE,
  },
  scenarios: {
    ...COMMON_MOCK_SCENARIOS,
    ...STDIO_ASK_MOCK_SCENARIOS,
    approval: 'mock:approval',
    'approval-resolved': 'mock:approval-resolved',
    'approval-turn-end': 'mock:approval-turn-end',
    'approval-malformed': 'mock:approval-malformed',
    'permission-late': 'mock:permission-late',
    // `mock:auth-error` is a gated failure-control prompt; the control's provider failure is a 400.
    'provider-error': 'mock:request-error',
    'provider-error-controlled': 'mock:auth-error',
    'provider-unavailable': 'mock:provider-unavailable',
    'post-success-refusal': 'mock:model-refusal:always',
    subagent: 'mock:subagents',
    'subagent-after-park': 'mock:subagent-after-park',
    'forked-skill': 'mock:forked-skill',
    'hook-after-park': 'mock:hook-after-park',
    // A line written after the last model call runs as the CLI's next queued turn.
    'steer-late': 'mock:hold',
  },
  // The parity cells this wire cannot carry (`PARITY_EXEMPTIONS`).
  parityExemptions: {
    P2: {
      kind: 'scenario-unconstructible',
      reason: 'Claude applies its built-in defaults itself and sends a can_use_tool request only when its permission mode and rules leave the call to the user, so no default ask exists for Squawk to answer.',
    },
    P5: {
      kind: 'scenario-unconstructible',
      reason: 'Claude acknowledges no control_response, so it cannot report that it refused an answer.',
    },
    P7: {
      kind: 'scenario-unconstructible',
      reason: 'A can_use_tool request carries everything its card needs, so Squawk shows the card at once and no classification window exists.',
    },
    P9: {
      kind: 'scenario-unconstructible',
      reason: 'Claude asks for an MCP tool with the ordinary can_use_tool request, which P1 routes to the cockpit card; it sends no MCP-specific approval request.',
    },
    // hearsay-tools/squawk#2452: the live A13/A14 rows run where a prompt acknowledgement can be
    // outstanding at a turn end with no human input held.
    A13: {
      kind: 'capability-absent',
      reason: PROMPT_ACK_REASON,
    },
    A14: {
      kind: 'capability-absent',
      reason: PROMPT_ACK_REASON,
    },
    // hearsay-tools/squawk#2443: the live row holds the nudge's acknowledgement on every wire that
    // acknowledges apart from its own write.
    A15: {
      kind: 'capability-absent',
      reason: 'Claude acknowledges input with its own stdin write, so a submitted nudge cannot wait for its acknowledgement. The cell pins the inverted assertion: every acknowledgement cancels its bound and the run continues to the cap.',
    },
    // A9: a native mid-turn ask.requested exists only where the declared native ask is answerable;
    // the parity kit checks this reason against the facts.
    A9: {
      kind: 'capability-absent',
      reason: 'Claude stream-json asks through squawk_ask; its wire emits no native mid-turn ask.requested (A3/A4 cover the squawk_ask policy).',
    },
    I2: {
      kind: 'capability-absent',
      reason: 'Claude 2.1.280 runs a stdin line written after the last model call as its own following result (queued_turn_count), so accepted input is never left unread (#505).',
    },
    // U12/U13: an agent-input acknowledgement the provider can delay or reject.
    U12: {
      kind: 'capability-absent',
      reason: 'Claude acknowledges agent input with the local stdin pipe write, so the provider cannot delay the acknowledgement. U3b covers its delivery beside a pending question.',
    },
    U13: {
      kind: 'capability-absent',
      reason: 'Claude acknowledges agent input with the local stdin pipe write; a written line has no provider rejection.',
    },
    // U27 (hearsay-tools/cezarion#1525): the late-acknowledgement entry needs a turn that ends
    // before its input is acknowledged.
    U27: {
      kind: 'capability-absent',
      reason: 'Claude acknowledges agent input with the local stdin pipe write, so no turn can end before its input is acknowledged; its fresh-step and Continue cells still run.',
    },
    // D1 (hearsay-tools/cezarion#2279), checked against the installed CLI on 2026-10-30.
    D1: {
      kind: 'capability-absent',
      reason: 'Claude Code 2.1.312 SendMessage and ListAgents also reach the session\'s own subagents, so no outbound tool is separate from subagent messaging; inbound messages from other sessions are refused on every launch (D3).',
    },
  },
} as const satisfies RunnerMock;
