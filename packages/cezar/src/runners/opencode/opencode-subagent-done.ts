import { fileURLToPath } from 'node:url';
import type { AgentRunSpec } from '@hearsay-tools/squawk/plugin';
import { withOpenCodePlugin } from './opencode-runtime-config.ts';

/** The plugin that refuses `squawk_done` from a subagent (hearsay-tools/squawk#5865). */
export const OPENCODE_SUBAGENT_DONE_PLUGIN = fileURLToPath(new URL('./opencode-subagent-done.mjs', import.meta.url));

/** Adds the plugin to the runtime config of a session that has Squawk's tools. */
export function opencodeSubagentDoneEnv(env: Record<string, string> | undefined, spec: Pick<AgentRunSpec, 'squawkTools'>): Record<string, string> | undefined {
  if (!spec.squawkTools) return env;
  return withOpenCodePlugin(env, OPENCODE_SUBAGENT_DONE_PLUGIN, 'CI tool unavailable: invalid supplied OpenCode runtime configuration');
}
