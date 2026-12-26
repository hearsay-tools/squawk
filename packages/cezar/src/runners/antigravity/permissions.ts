import { acpToolPolicy } from '@hearsay-tools/squawk/plugin/acp';
import { antigravityMcpTool, antigravityNativeToolName, antigravityTool } from './tool-normalization.ts';

/** Every process is returned to default mode before prompting: a saved mode must not bypass policy. */
export const permissionPolicy = acpToolPolicy({ nativeName: antigravityNativeToolName, mcpTool: antigravityMcpTool, tool: antigravityTool });
