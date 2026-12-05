import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { FetchFn } from '../../task-cli/http.ts';
import { formatMcpToolError, OPERATOR_MCP_TOOLS } from '../../task-cli/task-tools.ts';

export { formatMcpToolError } from '../../task-cli/task-tools.ts';

export const MCP_SERVER_NAME = 'squawk';

export const MCP_SERVER_INSTRUCTIONS = [
  'Squawk MCP server — manage coding agent tasks on a running Squawk cockpit.',
  '1. Call project_list first to discover registered project IDs.',
  '2. Pass `project` explicitly to every task_* tool (`task_list` also accepts "all"). There is no default project.',
  '3. Read `attention` and `attentionLabel` (derived by the cockpit) to see when a task needs input:',
  '   - `waiting` ("needs you" / "needs review"), `error`, or `permission` means the task needs you.',
  '   - `running` ("waiting for CI", "waiting for merge", "monitoring") or `none` ("waiting on N workers", usage-limit hold) means the task is still progressing on its own.',
  '4. Use task_wait (default mode "any", for ["attention"]) to hold on the server without polling.',
].join('\n');

export interface OrchestratorMcpOptions {
  origin: string;
  version?: string | undefined;
  fetch?: FetchFn | undefined;
  heartbeatMs?: number | undefined;
  /** Optional per-request hold cap (seconds, <= 25) for `task_wait`; primarily for fast tests. */
  holdSeconds?: number | undefined;
  /** When set (project-scoped bearer token), restricts `project_list` and rejects all other projects. */
  allowedProject?: string | undefined;
  /** Optional external abort signal (such as HTTP client disconnect) combined with MCP `extra.signal`. */
  requestSignal?: AbortSignal | undefined;
}

const TOOLS_BY_NAME = new Map(OPERATOR_MCP_TOOLS.map((entry) => [entry.definition.name, entry]));

export function createOrchestratorMcpServer(options: OrchestratorMcpOptions): Server {
  const server = new Server(
    { name: MCP_SERVER_NAME, version: options.version ?? '0.0.0' },
    { capabilities: { tools: {} }, instructions: MCP_SERVER_INSTRUCTIONS },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: OPERATOR_MCP_TOOLS.map((entry) => entry.definition),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const tool = TOOLS_BY_NAME.get(request.params.name);
    if (!tool) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ code: 'unknown_tool', error: `unknown tool '${request.params.name}'` }) }],
      };
    }
    const progressToken = extra._meta?.progressToken;
    const sendProgress = progressToken !== undefined
      ? async (progress: number, total: number, message: string) => {
        await extra.sendNotification({
          method: 'notifications/progress',
          params: { progressToken, progress, total, message },
        });
      }
      : undefined;
    const signal = options.requestSignal ? AbortSignal.any([extra.signal, options.requestSignal]) : extra.signal;
    try {
      const data = await tool.invoke(request.params.arguments, {
        origin: options.origin,
        fetch: options.fetch,
        heartbeatMs: options.heartbeatMs,
        holdSeconds: options.holdSeconds,
        allowedProject: options.allowedProject,
        signal,
        sendProgress,
      });
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    } catch (error) {
      return formatMcpToolError(error);
    }
  });
  return server;
}
