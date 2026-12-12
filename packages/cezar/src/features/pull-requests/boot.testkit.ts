import { registerCompletionObligation } from '../../core/completion-obligation-registry.ts';
import { registerWaitKind } from '../../workflows/run/wait-kind-registry.ts';
import { prWaitKind } from './pr-wait-kind.ts';
import { prWatchActiveCompletionObligation } from './pr-watch-obligation.ts';

// Import before the testkit that seals the wait and completion registries.
registerWaitKind(prWaitKind);
registerCompletionObligation(prWatchActiveCompletionObligation);
