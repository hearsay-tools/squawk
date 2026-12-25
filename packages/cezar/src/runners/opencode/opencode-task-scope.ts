import { fileURLToPath } from 'node:url';
import { withOpenCodePlugin } from './opencode-runtime-config.ts';

/** The plugin that keeps a governed session's `task` calls inside its own session tree. */
export const OPENCODE_TASK_SCOPE_PLUGIN = fileURLToPath(new URL('./opencode-task-scope.mjs', import.meta.url));

/**
 * Adds the task-scope plugin to the runtime config of a governed OpenCode session
 * (hearsay-tools/cezarion#2279). `env` is the session's extra env so far.
 */
export function opencodeTaskScopeEnv(
  env: Record<string, string> | undefined,
  restrict: boolean | undefined,
): Record<string, string> | undefined {
  if (!restrict) return env;
  return withOpenCodePlugin(env, OPENCODE_TASK_SCOPE_PLUGIN, 'Cross-task control unavailable: invalid supplied OpenCode runtime configuration');
}
