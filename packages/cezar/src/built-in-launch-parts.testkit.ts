import { registerBuiltInLaunchParts, sealBuiltInLaunchParts } from './built-in-launch-parts.ts';
import { completionObligationsSealed, sealCompletionObligations } from './core/completion-obligation-registry.ts';
import { registerCoreCompletionObligations } from './workflows/run/card-barrier.ts';

// Importing this module registers and seals the shipped built-in launch parts
// (`core:session-credential` and `artifacts`), as each process entry does through boot. A test
// that checks a bundled feature's part imports that feature's testkit first
// (`features/automations/launch-part.testkit.ts`, `features/webhooks/launch-part.testkit.ts`,
// `features/jobs/jobs.testkit.ts`, `features/workers/task-spawn.testkit.ts`,
// `features/conversations/conversations.testkit.ts`). Import it before `core-registries.testkit.ts`,
// which seals only core launch parts.
registerBuiltInLaunchParts();
sealBuiltInLaunchParts();
if (!completionObligationsSealed()) {
  registerCoreCompletionObligations();
  sealCompletionObligations();
}
