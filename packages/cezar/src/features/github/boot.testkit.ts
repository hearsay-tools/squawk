import { registerCompletionObligation } from '../../core/completion-obligation-registry.ts';
import { githubUnwatchedPrObligation } from './unwatched-pr-obligation.ts';

// Registers the bundled github feature's completion obligation before testkits that seal
// completion obligations (`cli-boot.testkit.ts`, `built-in-wait-kinds.testkit.ts`,
// `built-in-launch-parts.testkit.ts`, `core-registries.testkit.ts`). Tests that also need the
// GitHub forge registered before sealing `forges` import `built-in-forges.testkit.ts`.
registerCompletionObligation(githubUnwatchedPrObligation);
