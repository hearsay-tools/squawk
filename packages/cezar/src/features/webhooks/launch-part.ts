import type { LaunchPartDefinition } from '@hearsay-tools/squawk/plugin';
import { squawkCommand } from '@hearsay-tools/squawk/plugin';
import { agentWebhooksPrompt } from './prompt.ts';
import { agentWebhooks, readWebhooks } from './saved.ts';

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
    const saved = await readWebhooks({ id: cockpit.projectId, root: repoRoot, home }).catch(() => undefined);
    return { prompt: agentWebhooksPrompt(`${squawkCommand()} webhook`, agentWebhooks(saved?.webhooks ?? [])) };
  },
};
