import type { LaunchPartDefinition } from '@hearsay-tools/squawk/plugin';
import { registryEntry } from '../../workspace/registry-entry.ts';
import { agentWebhooks } from '../../workspace/webhooks.ts';
import { agentWebhooksPrompt, webhookCliCommand } from './prompt.ts';

/**
 * The "Project webhooks" part (hearsay-tools/cezarion#1576): the webhooks this project exposes
 * to agents, read from the registry when a session starts. Needs a cockpit to send through;
 * nothing exposed, or an unreadable registry, adds nothing.
 */
export const webhooksLaunchPart: LaunchPartDefinition = {
  id: 'webhooks',
  order: 20,
  async contribute({ cockpit, repoRoot, home }) {
    if (!cockpit) return undefined;
    const entry = await registryEntry(cockpit.projectId, repoRoot, home).catch(() => undefined);
    return { prompt: agentWebhooksPrompt(webhookCliCommand(), agentWebhooks(entry)) };
  },
};
