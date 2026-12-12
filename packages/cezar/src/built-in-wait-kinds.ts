import { registerCoreWaitKinds, registerSubagentWaitKind } from './workflows/run/wait-kinds.ts';

/** Shell composition: the runner's subagent wait and the core kinds (including core `task`
 *  waits), in row order. Bundled features register their own waits. */
export function registerBuiltInWaitKinds(): void {
  registerSubagentWaitKind();
  registerCoreWaitKinds();
}
export { sealWaitKinds as sealBuiltInWaitKinds } from './workflows/run/wait-kind-registry.ts';
