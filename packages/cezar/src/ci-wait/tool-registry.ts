import type { z } from 'zod';
import type { SquawkToolHandlers } from './controller.ts';
import type { AgentToolCallMeta } from '../core/agent-runner.ts';
import { createKeyedRegistry } from '../core/registry.ts';
import type { RunPatch } from '../runs/run-exits.ts';
import type { RunEvent, RunRecord } from '../runs/store.ts';

export type JsonObject = { type: 'object'; properties?: Record<string, unknown>; [key: string]: unknown };
export type AgentToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean | undefined; details: unknown };
/** The one run a tool session acts for. Reads and writes reach only that run. */
export interface AgentToolRun {
  read(): RunRecord | undefined;
  update(patch: RunPatch): RunRecord | undefined;
  appendEvent(event: { type: string; [key: string]: unknown }): RunEvent;
}
/** The trusted session a feature's tool handlers act for: bound to one run of one project, not a manager. */
export interface AgentToolSession {
  readonly runId: string;
  /** The project's data dir. */
  readonly dataDir: string;
  readonly run: AgentToolRun;
  /** True once the project's run manager is disposed. */
  disposed(): boolean;
  /** A keyed plugin service the server attaches after recovery (hearsay-tools/cezarion#1465). */
  awaitToolService<T = unknown>(key: string, signal: AbortSignal): Promise<T | undefined>;
}
/** One registration owns metadata, validation, transport policy and session dispatch. */
export interface AgentToolDefinition {
  name: string;
  description: string | (() => string);
  inputSchema: JsonObject | (() => JsonObject);
  trigger: string;
  label: string;
  /** Catalog position: lower lists first, ties keep registration order. Default `DEFAULT_AGENT_TOOL_ORDER`. */
  order?: number;
  enabled?(env: NodeJS.ProcessEnv): boolean;
  sessionHandlers?(session: AgentToolSession): Partial<SquawkToolHandlers>;
  sessionEnv?(env: NodeJS.ProcessEnv): Record<string, string>;
  envNames?(env: NodeJS.ProcessEnv): string[];
  maxBodyBytes?: number;
  timeoutMs?: number;
  schema: z.ZodType;
  runnerFields?: { ids: string[] };
  invalid(error: z.ZodError, input: unknown): unknown;
  oversized(): unknown;
  disabled?(): unknown;
  unavailable(error?: unknown, input?: unknown): unknown;
  /** Wait registration receipts survive session revocation after their commit. */
  committedReceipt?: boolean;
  /** `meta` is the runner's own data about the call; the model cannot set it. */
  handle(handlers: SquawkToolHandlers, input: unknown, signal: AbortSignal, meta?: AgentToolCallMeta): Promise<unknown>;
  format?(answer: unknown): AgentToolResult;
  invoke(input: unknown): Promise<AgentToolResult>;
}
const registry = createKeyedRegistry<string, AgentToolDefinition>({
  name: 'Agent tool registry', reservedKeys: ['ci-wait'], bootHint: 'Call registerBuiltInTools(), then sealAgentTools() at boot.',
});
export const registerAgentTool = (tool: AgentToolDefinition): void => registry.register(tool.name, tool);
/** Throws what `registerAgentTool` would throw for this tool, without registering it. */
export const checkAgentToolRegistration = (tool: AgentToolDefinition): void => registry.check(tool.name, tool);
export const sealAgentTools = registry.seal;
export const agentToolsSealed = registry.isSealed;
/**
 * Catalog slots. Core lifecycle tools list first, then bundled tools that declare a slot between
 * them (Preview uses 20), then the session task tools, then every other tool in registration order.
 * Plugin load order is folder order, so a slot keeps the catalog stable however features load.
 */
export const CORE_AGENT_TOOL_ORDER = 10;
export const SESSION_TASK_AGENT_TOOL_ORDER = 30;
export const DEFAULT_AGENT_TOOL_ORDER = 100;
const orderOf = (tool: AgentToolDefinition): number => tool.order ?? DEFAULT_AGENT_TOOL_ORDER;
/** Every registered tool in catalog order. Array.prototype.sort is stable, so ties keep registration order. */
export const registeredAgentTools = (): AgentToolDefinition[] => registry.values().sort((a, b) => orderOf(a) - orderOf(b));
export const agentTool = registry.get;
export const agentToolNames = registry.keys;
export function enabledAgentTools(env: NodeJS.ProcessEnv = process.env): AgentToolDefinition[] {
  return registeredAgentTools().filter(tool => !tool.enabled || tool.enabled(env));
}
export function agentToolMetadata(tool: AgentToolDefinition) {
  return { name: tool.name, description: typeof tool.description === 'function' ? tool.description() : tool.description,
    inputSchema: typeof tool.inputSchema === 'function' ? tool.inputSchema() : tool.inputSchema,
    trigger: tool.trigger, label: tool.label };
}
export function agentToolInstructions(tools: Array<{ name: string; trigger: string }>): string {
  return ['The interface to Squawk, the orchestrator running this session. Load a tool below when its situation comes up.',
    ...tools.map(tool => `- ${tool.name}: ${tool.trigger}`)].join('\n');
}

/** Adapters receive transport policy with metadata so feature hints stay feature-owned. */
export function agentToolTransport(tool: AgentToolDefinition) {
  const answer = tool.unavailable();
  return { timeoutMs: tool.timeoutMs ?? 15_000,
    unavailable: formatAgentToolAnswer(tool, answer) };
}
export function formatAgentToolAnswer(tool: AgentToolDefinition, answer: unknown): AgentToolResult {
  return tool.format ? tool.format(answer) : { content: [{ type: 'text', text: JSON.stringify(answer) }], details: answer };
}
