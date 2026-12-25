import { type RunnerMock, COMMON_MOCK_SCENARIOS, STDIO_ASK_MOCK_SCENARIOS, PROVIDER_ERROR_MOCK_SCENARIOS } from '@hearsay-tools/squawk/plugin';

const {
  'no-progress-ack-only': _ackWithoutTurn,
  'silent-tail-no-reply': _noReply,
  'silent-tail-late-reply': _lateReply,
  ...commonScenarios
} = COMMON_MOCK_SCENARIOS;

/** The devin runner's native mock and its scenario adapter (the `mock` part). Data only. */
export const DEVIN_MOCK = {
  sessionStore: { env: 'HSQ_MOCK_DEVIN_SESSIONS_FILE', argsFileSuffix: '.devin-sessions.json' },
  script: 'mock-devin.mjs',
  toolGrantObservation: 'permission-policy',
  promptResponseEndsTurn: true,
  defaultApprovalEcho: 'Approval response: allow',
  malformedApprovalEcho: 'Malformed permission refused',
  binEnv: 'HSQ_DEVIN_BIN',
  missingSession: { session: 'unknown-id' },
  askResumeCases: [{ kind: 'squawk_ask', scenario: 'ask-resume', answer: 'Library: Vitest' }],
  scenarios: {
    ...commonScenarios,
    ...STDIO_ASK_MOCK_SCENARIOS,
    ...PROVIDER_ERROR_MOCK_SCENARIOS,
    approval: 'mock:approval',
    'approval-turn-end': 'mock:approval-turn-end',
    'approval-malformed': 'mock:approval-malformed',
    'permission-default': 'mock:permission-default',
    'provider-unavailable': 'mock:provider-unavailable',
  },
  scenarioEnv: {
    approval: { HSQ_APPROVAL_GATE: '1' },
    'approval-turn-end': { HSQ_APPROVAL_GATE: '1' },
    'cezar-done': { HSQ_APPROVAL_GATE: '1' },
  },
  approvalDecisions: [
    { pick: 'allow', echo: 'Approval response: allow' },
    { pick: 'deny', echo: 'Approval response: deny' },
  ],
  parityExemptions: {
    A9: { kind: 'capability-absent', reason: 'Devin ACP exposes no native human-question tool; human asks go through squawk_ask over the HTTP MCP bridge.' },
    A13: { kind: 'capability-absent', reason: "An ACP session/prompt is acknowledged by its turn's first agent work or its prompt response, so no independent ACK can remain pending after the carrying turn." },
    A14: { kind: 'capability-absent', reason: "An ACP session/prompt is acknowledged by its turn's first agent work or its prompt response, so no independent ACK can remain pending on Continue." },
    A15: { kind: 'capability-absent', reason: "An ACP session/prompt is acknowledged by its turn's first agent work or its prompt response, so an unanswered independent ACK cannot leave a completed nudge turn behind it." },
    U20h: { kind: 'capability-absent', reason: "An ACP session/prompt is acknowledged by its turn's first agent work or its prompt response, so an independently acknowledged refusal cannot park before its turn ends." },
    U22s: { kind: 'capability-absent', reason: "An ACP session/prompt is acknowledged by its turn's first agent work or its prompt response, so the silent refusal variant cannot independently acknowledge a nudge without completing its turn." },
    U27: { kind: 'capability-absent', reason: "An ACP session/prompt is acknowledged by its turn's first agent work or its prompt response, so no independent ACK can arrive after the carrying turn completes." },
    N8: { kind: 'scenario-unconstructible', reason: "An idle ACP session/prompt starts a normalized turn on write and is acknowledged by that turn's first agent work or completion; no idle ACK without turn-start exists." },
    F8: { kind: 'scenario-unconstructible', reason: 'An idle ACP session/prompt cannot acknowledge a nudge without opening a turn.' },
    F9: { kind: 'scenario-unconstructible', reason: "An idle ACP session/prompt is acknowledged by its turn's first agent work or response; a silent nudge ACK with its reply after the bound cannot be constructed." },
    UI1: { kind: 'capability-absent', reason: 'Devin ACP tracks plans via mode and file metadata rather than ACP plan entry updates.' },
    UI2: { kind: 'capability-absent', reason: 'Devin ACP runs hooks/cogs internally with no ACP hook frame.' },
    R77: { kind: 'scenario-unconstructible', reason: 'Devin ACP runs hooks/cogs internally with no ACP hook frame after a park.' },
    D1: { kind: 'capability-absent', reason: 'Devin CLI exposes no cross-session messaging tool in its default ACP toolset.' },
    D3: { kind: 'capability-absent', reason: 'Devin CLI exposes no cross-session messaging tool in its default ACP toolset.' },
    P3: { kind: 'scenario-unconstructible', reason: 'ACP has no provider notification that resolves its own pending permission.' },
    P5: { kind: 'scenario-unconstructible', reason: 'ACP JSON-RPC has no response to a permission response that can reject the reply.' },
    P7: { kind: 'scenario-unconstructible', reason: 'ACP accept-edits mode permission policy has no asynchronous configuration classification window.' },
    P9: { kind: 'scenario-unconstructible', reason: 'ACP MCP calls use the ordinary session/request_permission wire rather than a distinct MCP approval request.' },
  },
} as const satisfies RunnerMock;
