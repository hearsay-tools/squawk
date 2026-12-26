import { z } from 'zod';
import { unknownToolGrant } from '../agent-runner-values.ts';
import type { ToolGrant } from '../agent-runner.ts';
import type { UiToolItem } from '../ui-events.ts';
import type { AcpPermissionOutcome, AcpPermissionRequest } from './protocol.ts';

/** How one agent names the tool of a `session/request_permission` call. */
export interface AcpToolNaming {
  /** The agent's own name of the tool. */
  nativeName(toolCall: Record<string, unknown>): string;
  /** The server and tool of an MCP call; undefined for any other call. */
  mcpTool(toolCall: Record<string, unknown>): { server: string; tool: string } | undefined;
  /** The Squawk name and input, such as `Bash` with `{ command }`. */
  tool(toolCall: Record<string, unknown>): Partial<Pick<UiToolItem, 'name' | 'input'>>;
}

/** Answers a permission request from the step's tool grant. Undefined: the user decides.
 *  `trustedNames` are Squawk's own tools, as `<server>_<tool>`. */
export type AcpToolPolicy = (grant: ToolGrant, request: AcpPermissionRequest, approvalGate?: boolean, trustedNames?: readonly string[]) => AcpPermissionOutcome | undefined;

function allowedTools(grant: ToolGrant): readonly string[] | undefined {
  switch (grant.kind) {
    case 'unset': return undefined;
    case 'explicit': case 'inherited': case 'step-default': return grant.tools;
    default: return unknownToolGrant(grant);
  }
}
function selected(request: AcpPermissionRequest, permitted: boolean): AcpPermissionOutcome {
  const option = request.options.find(option => option.kind === (permitted ? 'allow_once' : 'reject_once'));
  return option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' };
}
const commandInputSchema = z.object({ command: z.string() });
function commandAllowed(input: unknown, prefixes: readonly string[]): boolean {
  if (!prefixes.length) return true;
  const parsed = commandInputSchema.safeParse(input);
  if (!parsed.success || /[;&|`$<>\\\n\r]/.test(parsed.data.command)) return false;
  return prefixes.some(prefix => parsed.data.command === prefix || parsed.data.command.startsWith(`${prefix} `));
}

/** The policy that holds an agent to the step's tool grant. The agent must run in a mode that asks
 *  before each tool: a saved mode that does not ask bypasses the policy. */
export function acpToolPolicy(naming: AcpToolNaming): AcpToolPolicy {
  return (grant, request, approvalGate = false, trustedNames = []) => {
    const mcp = naming.mcpTool(request.toolCall);
    if (mcp && trustedNames.includes(`${mcp.server}_${mcp.tool}`)) return selected(request, true);
    const tool = naming.tool(request.toolCall);
    const names = allowedTools(grant);
    const prefixes = grant.bashAllowlist ?? [];
    const native = mcp ? `${mcp.server}_${mcp.tool}` : naming.nativeName(request.toolCall);
    const name = mcp ? native : tool.name ?? native;
    const named = names === undefined || names.some(allowed => allowed === name || allowed === native || (!!mcp && allowed === `mcp__${mcp.server}__${mcp.tool}`));
    const permitted = named && (!!mcp || tool.name !== 'Bash' || commandAllowed(tool.input, prefixes));
    // An unset grant leaves native approvals in control, as on the other adapters.
    if ((names === undefined && !prefixes.length) || (!permitted && approvalGate)) return undefined;
    return selected(request, permitted);
  };
}
