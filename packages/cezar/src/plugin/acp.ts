/**
 * Agent Client Protocol (ACP v1): the wire (session, transport, event sink, protocol schemas) and
 * the runner session built on it (`@hearsay-tools/squawk/plugin/acp`). Kept separate from `@hearsay-tools/squawk/plugin` so
 * non-ACP runners do not load the ACP session layer.
 */

// The wire.
export { acpTextFailure, initializeSchema, permissionSchema, recordSchema } from '../core/acp/protocol.ts';
export type {
  AcpAsk, AcpAskRefusal, AcpHooks, AcpInitializeResult, AcpPermissionOutcome, AcpPermissionRequest, AcpSettledTool,
} from '../core/acp/protocol.ts';
export { AcpRpcError, AcpTransport } from '../core/acp/transport.ts';
export type { RpcId } from '../core/acp/transport.ts';
export { AcpSession } from '../core/acp/session.ts';
export type { AcpOpenOptions, AcpSessionOptions } from '../core/acp/session.ts';
export { AcpEvents } from '../core/acp/events.ts';
export type { AcpEventSink } from '../core/acp/events.ts';
export { acpPromptUsage, addUsage } from '../core/acp/usage.ts';

// The runner session: one agent process, from spawn to exit.
export { AcpRunner } from '../core/acp/runner.ts';
export type { AcpRunnerOptions, AcpRunnerParts } from '../core/acp/runner.ts';
export { AcpAgentSession } from '../core/acp/agent-session.ts';
export type { AcpAgent, AcpOpening } from '../core/acp/agent-session.ts';
export type { AcpInput, AcpInputGate } from '../core/acp/agent-input.ts';
export type { AcpLaunch } from '../core/acp/agent-process.ts';
export { acpToolPolicy } from '../core/acp/tool-policy.ts';
export type { AcpToolNaming, AcpToolPolicy } from '../core/acp/tool-policy.ts';
export { acpMcpBridge } from '../core/acp/mcp-bridge.ts';
export type { AcpMcpBridge } from '../core/acp/mcp-bridge.ts';

// The fixture mapper of a runner's parity mock.
export { createAcpReplay, mapAcpFrame, statelessReplay } from '../core/acp/replay.ts';
export type { AcpReplayHooks, AcpReplayState } from '../core/acp/replay.ts';
