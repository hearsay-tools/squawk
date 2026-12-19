/**
 * The bundled conversations feature (spec 2026-12-03-task-actors Decision 4):
 * - `hsq message` CLI over `/api/v1/conversations/*`
 * - `kind: 'request'` wait kind
 * - `conversations:open-requests` completion obligation
 * - `conversations:activity-requests` Activity request reader
 * - `conversations:routes` session routes (`/api/v1/conversations/*`) on `CoreSessionController`
 * - `conversations:reconciler` family reconcile participant
 * - `conversations` capability (for cockpit gating)
 * - `conversations` launch prompt part (`order: 25`)
 *
 * Registers solely through `SquawkPluginApi`; nothing outside this folder imports it.
 */
import type { CapabilityDefinition, CliCommandDefinition, SquawkPluginApi } from '@hearsay-tools/squawk/plugin';
import { conversationsActivityRequestReader } from './activity-requests.ts';
import { conversationsOpenRequestsObligation } from './completion-obligations.ts';
import { conversationsReconcileParticipant } from './conversation-reconciler.ts';
import { conversationsLaunchPart } from './launch-part.ts';
import { requestWaitKindRegistration } from './request-wait-kind.ts';
import { conversationsSessionRoute } from './routes.ts';
import { registerConversationsSettings } from './settings.ts';

/** `hsq message`: task conversations CLI over `/api/v1/conversations/*`. */
export const messageCliCommand: CliCommandDefinition = {
  name: 'message',
  usage: ["  hsq message               message tasks (see: message --help)"],
  parseMode: 'subcommand',
  homeMode: 'none',
  runtimeMode: 'none',
  load: async () => (await import('./cli.ts')).runMessageCommand,
};

/** Published in `GET /api/v1/capabilities` so the cockpit gates messaging controls on this feature. */
export const conversationsCapability: CapabilityDefinition = {
  name: 'conversations',
  evaluate: () => true,
};

export default function setup(api: SquawkPluginApi): void {
  api.registerCliCommand(messageCliCommand);
  api.registerWaitKind(requestWaitKindRegistration());
  api.registerCompletionObligation(conversationsOpenRequestsObligation);
  api.registerActivityRequestReader(conversationsActivityRequestReader);
  api.registerSessionRoute(conversationsSessionRoute);
  api.registerFamilyReconcileParticipant(conversationsReconcileParticipant);
  api.registerCapability(conversationsCapability);
  api.registerLaunchPart(conversationsLaunchPart);
  registerConversationsSettings(api);
}
