import { registerPrWaitKind } from './ci-wait/pr-wait-kind.ts';
import { registerRequestWaitKind } from './delegation/request-wait-kind.ts';
import { registerCoreWaitKinds, registerSubagentWaitKind } from './workflows/run/wait-kinds.ts';

/** Shell composition: the forge, delegation request waits, the runner's subagent wait and the core
 *  kinds (including core `task` waits), in row order. It only registers; the boot boundary seals. */
export function registerBuiltInWaitKinds(): void {
  registerPrWaitKind();
  registerRequestWaitKind();
  registerSubagentWaitKind();
  registerCoreWaitKinds();
}
export { sealWaitKinds as sealBuiltInWaitKinds } from './workflows/run/wait-kind-registry.ts';
