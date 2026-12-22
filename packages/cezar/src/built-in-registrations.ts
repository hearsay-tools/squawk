import { registerBuiltInLaunchParts } from './built-in-launch-parts.ts';
import { registerBuiltInTools } from './built-in-tools.ts';
import { registerBuiltInWaitKinds } from './built-in-wait-kinds.ts';
import { registerBuiltInCardKinds } from './core/manual-card.ts';
import { registerQuestionCardKind } from './core/question-card.ts';
import { registerStartTaskCardKind } from './server/start-task-card.ts';
import { registerCoreCompletionObligations } from './workflows/run/card-barrier.ts';
import { registerBuiltInStepKinds } from './workflows/step-kind-registry.ts';

/**
 * Register every named entry core itself adds to a registry a plugin can also fill, except the CLI
 * commands, which a cold boot registers alone (`built-in-cli-commands.ts`). Boot calls it before
 * the first plugin loads. Importing this module registers nothing.
 */
export function registerCoreEntries(): void {
  registerBuiltInLaunchParts();
  registerBuiltInStepKinds();
  registerBuiltInTools();
  registerBuiltInWaitKinds();
  registerBuiltInCardKinds();
  registerQuestionCardKind();
  registerStartTaskCardKind();
  registerCoreCompletionObligations();
}
