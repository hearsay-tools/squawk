import { registerPrWaitKind } from './ci-wait/pr-wait-kind.ts';
import { registerCoreWaitKinds, registerSubagentWaitKind } from './workflows/run/wait-kinds.ts';

/** Shell composition: the forge, the runner's subagent wait and the core kinds (including core `task`
 *  waits), in row order. `request` waits register through `features/conversations/`. */
export function registerBuiltInWaitKinds(): void {
  registerPrWaitKind();
  registerSubagentWaitKind();
  registerCoreWaitKinds();
}
export { sealWaitKinds as sealBuiltInWaitKinds } from './workflows/run/wait-kind-registry.ts';
