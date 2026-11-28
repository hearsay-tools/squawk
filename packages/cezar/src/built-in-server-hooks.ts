/**
 * Temporary built-in server lifecycle hook registration for automations (hearsay-tools/squawk#4442).
 * Moves into `features/automations/index.ts` and is deleted in `hearsay-tools/squawk#4444`.
 */
import { registerServerHook, type ServerHookDefinition } from './core/server-hook-registry.ts';
import { getAutomationsServerRuntime } from './server/automations-routes.ts';

export const automationsServerHook: ServerHookDefinition = {
  id: 'automations',
  onAppCreated: (context) => { getAutomationsServerRuntime(context); },
  onProjectContextBuilt: (project, context) => getAutomationsServerRuntime(context).onProjectContextBuilt(project),
  onProjectContextDisposed: (project, context) => getAutomationsServerRuntime(context).onProjectContextDisposed(project),
  onServerStart: (context, start) => getAutomationsServerRuntime(context).onServerStart(start),
  onServerStop: (context) => getAutomationsServerRuntime(context).onServerStop(),
  runSearchLabels: (project, context) => getAutomationsServerRuntime(context).runSearchLabels(project),
};

export const BUILT_IN_SERVER_HOOKS: readonly ServerHookDefinition[] = [
  automationsServerHook,
];

/** Register the temporary built-in server hooks. Idempotent for the same objects. */
export function registerBuiltInServerHooks(): void {
  for (const hook of BUILT_IN_SERVER_HOOKS) registerServerHook(hook);
}
