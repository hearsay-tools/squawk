import { z, type UiToolItem } from '@hearsay-tools/squawk/plugin';
import { DEVIN_MCP_NAME } from './mcp-name.ts';

const fields = z.record(z.string(), z.unknown());

const TOOL_NAMES: Readonly<Record<string, string>> = {
  exec: 'Bash',
  bash: 'Bash',
  run_command: 'Bash',
  read_file: 'Read',
  read: 'Read',
  view_file: 'Read',
  edit_file: 'Edit',
  edit: 'Edit',
  str_replace: 'Edit',
  write_file: 'Write',
  write: 'Write',
  create_file: 'Write',
  grep: 'Grep',
  grep_search: 'Grep',
  glob: 'Glob',
  find_by_name: 'Glob',
  list_dir: 'Glob',
  web_search: 'WebSearch',
  web_fetch: 'WebFetch',
  fetch_url: 'WebFetch',
};

/** Devin ACP sends `_meta['cognition.ai/inferenceToolName']`, or `name`, or a decorated title. */
export function devinNativeToolName(update: Record<string, unknown>): string {
  const meta = fields.safeParse(update._meta).data;
  const inferred = meta?.['cognition.ai/inferenceToolName'];
  if (typeof inferred === 'string' && inferred) return inferred;
  if (typeof update.name === 'string' && update.name) return update.name;
  if (typeof update.toolCallId === 'string') {
    const prefix = /^([a-zA-Z0-9_-]+):\d+#/.exec(update.toolCallId)?.[1];
    if (prefix) return prefix;
  }
  return typeof update.title === 'string' ? update.title.replace(/^(Run |Running )/, '').replace(/\?$/, '') : '';
}

/** Recognizes MCP tools named `mcp_<server>_<tool>`, `mcp__<server>__<tool>`, or `<server>__<tool>`. */
export function devinMcpTool(update: Record<string, unknown>): { server: string; tool: string } | undefined {
  const name = devinNativeToolName(update);
  const doublePrefix = /^mcp__([A-Za-z0-9_-]+)__(.+)$/.exec(name);
  if (doublePrefix) return { server: doublePrefix[1]!, tool: doublePrefix[2]! };
  const session = /^mcp_((?:squawk|cezar_ci)_[0-9a-f]{32})_(.+)$/.exec(name);
  if (session) return { server: session[1]!, tool: session[2]! };
  const own = `mcp_${DEVIN_MCP_NAME}_`;
  if (name.startsWith(own) && name.length > own.length) return { server: DEVIN_MCP_NAME, tool: name.slice(own.length) };
  const ownDouble = `${DEVIN_MCP_NAME}__`;
  if (name.startsWith(ownDouble) && name.length > ownDouble.length) return { server: DEVIN_MCP_NAME, tool: name.slice(ownDouble.length) };
  const single = /^mcp_([A-Za-z0-9-]+)_(.+)$/.exec(name);
  return single ? { server: single[1]!, tool: single[2]! } : undefined;
}

function extractOutput(update: Record<string, unknown>): Partial<UiToolItem> {
  const result: Partial<UiToolItem> = {};
  const meta = fields.safeParse(update._meta).data;
  const termExit = fields.safeParse(meta?.terminal_exit).data;
  if (typeof termExit?.exit_code === 'number') result.exitCode = termExit.exit_code;

  const rawOutput = fields.safeParse(update.rawOutput).data;
  if (rawOutput) {
    if (typeof rawOutput.output === 'string') result.output = rawOutput.output;
    if (typeof rawOutput.exit_code === 'number') result.exitCode = rawOutput.exit_code;
  } else if (typeof update.rawOutput === 'string') {
    result.output = update.rawOutput;
  }

  if (result.output === undefined && Array.isArray(update.content)) {
    const texts: string[] = [];
    for (const part of update.content) {
      const rec = fields.safeParse(part).data;
      const inner = fields.safeParse(rec?.content).data;
      if (inner?.type === 'text' && typeof inner.text === 'string') texts.push(inner.text);
    }
    if (texts.length) result.output = texts.join('');
  }
  return result;
}

export function devinTool(update: Record<string, unknown>, previous?: UiToolItem): Partial<Omit<UiToolItem, 'id' | 'kind'>> {
  const input = fields.safeParse(update.rawInput).data;
  const title = typeof update.title === 'string' ? update.title : previous?.title ?? '';
  const nativeName = devinNativeToolName({ ...update, title });
  const name = TOOL_NAMES[nativeName] ?? (update.kind === 'execute' ? 'Bash' : undefined);
  const result: Partial<Omit<UiToolItem, 'id' | 'kind'>> = {};
  if (name) result.name = name;
  const mcp = devinMcpTool({ ...update, title });
  if (mcp) {
    result.name = mcp.tool;
    result.title = mcp.tool;
  }
  const command = typeof input?.command === 'string' ? input.command : typeof input?.CommandLine === 'string' ? input.CommandLine : undefined;
  if (command !== undefined) {
    const cwd = typeof input?.cwd === 'string' ? input.cwd : typeof input?.Cwd === 'string' ? input.Cwd : undefined;
    result.input = { command, ...(cwd === undefined ? {} : { cwd }) };
  }
  Object.assign(result, extractOutput(update));
  return result;
}
