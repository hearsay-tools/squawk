import {
  TASK_HISTORY_LIMITS,
  taskHistoryPageSchema,
  taskHistoryReadRequestSchema,
  taskHistorySearchRequestSchema,
  taskHistorySearchResultSchema,
} from '@open-mercato/cezar-contract/task-history';
import type { z } from 'zod';
import { invokeRemoteTool } from '../ci-wait/client.ts';
import type { SquawkToolHandlers } from '../ci-wait/controller.ts';
import { CORE_AGENT_TOOL_ORDER, type AgentToolDefinition, type AgentToolResult, type AgentToolSession, type JsonObject } from '../ci-wait/tool-registry.ts';
import { readConversationPage, searchConversation } from '../runs/conversation-search.ts';
import { formatZodError } from './task-tools-schemas.ts';

/**
 * `squawk_history_search` and `squawk_history_read` (hearsay-tools/squawk#6369): a session reads
 * the conversation of its own task. They are bound to the live session and take no task ID, so they
 * work without a task credential. `task-tools.ts` holds the `task_history_*` pair, which names
 * another task and goes through the access check of the task API. Both pairs share these inputs.
 */

const number = (description: string) => ({ type: 'integer', minimum: 0, description });
const INCLUDE_TOOLS = { type: 'boolean', description: 'Also include tool calls, tool results and errors (default false: messages only).' };

export const HISTORY_SEARCH_PROPS = {
  query: { type: 'string', minLength: 1, maxLength: TASK_HISTORY_LIMITS.queryChars, description: 'Literal text to find, in any letter case.' },
  includeTools: INCLUDE_TOOLS,
  limit: { type: 'integer', minimum: 1, maximum: TASK_HISTORY_LIMITS.matches.max, description: `Max matches to return (default ${TASK_HISTORY_LIMITS.matches.default}).` },
  after: number('Continue a search: only matches after this message number.'),
};
export const HISTORY_READ_PROPS = {
  around: number('Read the exchange around this message number.'),
  before: number('Read the entries just before this message number.'),
  after: number('Read the entries just after this message number.'),
  includeTools: INCLUDE_TOOLS,
  maxChars: { type: 'integer', minimum: 1, maximum: TASK_HISTORY_LIMITS.readChars.max, description: `Max characters of text to return (default ${TASK_HISTORY_LIMITS.readChars.default}).` },
};

const STATE_HELP = 'When history.state is not "complete", messages can be missing: do not read an empty answer as "never said".';
export const HISTORY_SEARCH_HELP = `Searches the first prompt, messages and replies of every session, oldest match first. Each match has a message number that never changes. Pass next as after to continue. ${STATE_HELP}`;
export const HISTORY_READ_HELP = `Returns entries in order, oldest first; without a position, the latest ones. Numbers never change: pass older as before, or newer as after, to page. fullLength marks a text that is cut. ${STATE_HELP}`;

export function historyInputSchema(properties: Record<string, unknown>, required: string[], id?: unknown): JsonObject {
  return {
    type: 'object',
    required: [...(id ? ['id'] : []), ...required],
    additionalProperties: false,
    properties: { ...(id ? { id } : {}), ...properties },
  };
}

const UNAVAILABLE = { code: 'unavailable', error: 'The history of this task cannot be read now: the owning session is closed or could not be reached.' };

function format(answer: unknown): AgentToolResult {
  const failed = Boolean(answer && typeof answer === 'object' && 'error' in answer);
  return { content: [{ type: 'text', text: JSON.stringify(answer) }], ...(failed ? { isError: true } : {}), details: answer };
}

interface OwnHistoryTool<S extends z.ZodType> {
  name: string;
  label: string;
  description: string;
  trigger: string;
  inputSchema: JsonObject;
  schema: S;
  answer: z.ZodType;
  read(dataDir: string, run: NonNullable<ReturnType<AgentToolSession['run']['read']>>, input: z.output<S>, signal: AbortSignal): Promise<unknown>;
}

function ownHistoryTool<S extends z.ZodType>({ read, answer, ...tool }: OwnHistoryTool<S>): AgentToolDefinition {
  const timeoutMs = 30_000;
  return {
    ...tool,
    order: CORE_AGENT_TOOL_ORDER,
    timeoutMs,
    maxBodyBytes: 16_384,
    invalid: error => ({ code: 'invalid_input', error: formatZodError(error) }),
    oversized: () => ({ code: 'invalid_input', error: 'The arguments exceed 16 KiB.' }),
    unavailable: () => UNAVAILABLE,
    format,
    sessionHandlers: session => ({
      tools: {
        [tool.name]: async (input, signal) => {
          const run = session.run.read();
          return run ? answer.parse(await read(session.dataDir, run, input as z.output<S>, signal)) : UNAVAILABLE;
        },
      },
    }),
    handle: async (handlers: SquawkToolHandlers, input, signal) => await handlers.tools?.[tool.name]?.(input, signal) ?? UNAVAILABLE,
    invoke: input => invokeRemoteTool(tool.name, input, process.env, { timeoutMs, unavailable: format(UNAVAILABLE) }),
  };
}

export const ownHistoryAgentTools: AgentToolDefinition[] = [
  ownHistoryTool({
    name: 'squawk_history_search',
    label: 'Search own history',
    description: `Find text in the whole conversation of your own task, earlier sessions included. ${HISTORY_SEARCH_HELP}`,
    trigger: 'load when you need to find what was said, asked or decided earlier in this task, also in a previous session.',
    inputSchema: historyInputSchema(HISTORY_SEARCH_PROPS, ['query']),
    schema: taskHistorySearchRequestSchema,
    answer: taskHistorySearchResultSchema,
    read: searchConversation,
  }),
  ownHistoryTool({
    name: 'squawk_history_read',
    label: 'Read own history',
    description: `Read the conversation of your own task, earlier sessions included. ${HISTORY_READ_HELP}`,
    trigger: 'load when you need the original messages of this task, also those of a previous session.',
    inputSchema: historyInputSchema(HISTORY_READ_PROPS, []),
    schema: taskHistoryReadRequestSchema,
    answer: taskHistoryPageSchema,
    read: readConversationPage,
  }),
];
