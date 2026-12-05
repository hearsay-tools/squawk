import { registerBuiltInCliCommands } from '../../built-in-cli-commands.ts';
import { registerActivityRequestReader } from '../../core/activity-requests-registry.ts';
import { registerCapability } from '../../core/capability-registry.ts';
import { registerCliCommand } from '../../core/cli-registry.ts';
import { registerCompletionObligation } from '../../core/completion-obligation-registry.ts';
import { registerFamilyReconcileParticipant } from '../../core/family-reconcile-registry.ts';
import { registerLaunchPart } from '../../core/launch-registry.ts';
import { registerSessionRoute } from '../../core/session-route-registry.ts';
import { registerWaitKind } from '../../workflows/run/wait-kind-registry.ts';
import { conversationsActivityRequestReader } from './activity-requests.ts';
import { conversationsOpenRequestsObligation } from './completion-obligations.ts';
import { conversationsReconcileParticipant } from './conversation-reconciler.ts';
import { conversationsCapability, messageCliCommand } from './index.ts';
import { conversationsLaunchPart } from './launch-part.ts';
import { requestWaitKindRegistration } from './request-wait-kind.ts';
import { conversationsSessionRoute } from './routes.ts';

// Registers everything the bundled conversations feature adds, as its setup does. Import before
// testkits that seal those registries (`cli-boot.testkit.ts`, `built-in-wait-kinds.testkit.ts`,
// `built-in-launch-parts.testkit.ts`, `core-registries.testkit.ts`).
registerBuiltInCliCommands();
registerCliCommand(messageCliCommand);
registerWaitKind(requestWaitKindRegistration());
registerCompletionObligation(conversationsOpenRequestsObligation);
registerActivityRequestReader(conversationsActivityRequestReader);
registerSessionRoute(conversationsSessionRoute);
registerFamilyReconcileParticipant(conversationsReconcileParticipant);
registerCapability(conversationsCapability);
registerLaunchPart(conversationsLaunchPart);
