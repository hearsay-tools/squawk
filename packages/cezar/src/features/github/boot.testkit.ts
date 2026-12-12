import { registerCompletionObligation } from '../../core/completion-obligation-registry.ts';
import { registerWaitKind } from '../../workflows/run/wait-kind-registry.ts';
import { githubUnwatchedPrObligation } from './unwatched-pr-obligation.ts';
import { workflowRunWait } from './workflow-run-wait.ts';

// Import before testkits that seal the wait and completion registries. Tests that also
// need the GitHub forge registered before sealing forges import built-in-forges.testkit.ts.
registerWaitKind(workflowRunWait);
registerCompletionObligation(githubUnwatchedPrObligation);
