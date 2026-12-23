import { savedWebhooksNotice, WEBHOOKS_PLUGIN_PACKAGE } from '@open-mercato/cezar-contract/saved-webhooks-notice';
import { knownCliCommand } from '../core/cli-registry.ts';
import type { Home } from '../home/home.ts';
import { readPluginsManifest } from '../plugin/trust-store.ts';
import { loadWorkspaceConfig, type WorkspaceProject } from './config.ts';

const hasUrl = (value: unknown): boolean => {
  const url = (value as { url?: unknown } | null | undefined)?.url;
  return typeof url === 'string' && url.trim() !== '';
};

/** Whether the project entry holds a webhook that the Webhooks plugin can send to. */
const hasSavedWebhook = ({ webhooks, webhook }: WorkspaceProject): boolean =>
  (Array.isArray(webhooks) && webhooks.some(hasUrl)) || hasUrl(webhook);

/** An unreadable plugins.json can hold the package, and boot reports the file itself: no notice beside that. */
function mayBeInstalled(home: Pick<Home, 'pluginsManifest'>): boolean {
  const read = readPluginsManifest(home);
  if (read.kind !== 'ok') return read.kind === 'corrupt';
  return Object.values(read.manifest.plugins).some(({ packageName }) => packageName === WEBHOOKS_PLUGIN_PACKAGE);
}

/**
 * How many projects have saved webhooks that nothing sends to (ADR 0088 § 5), or undefined when no
 * notice is due: no webhook is saved, a loaded plugin gives the command `webhook`, or the Webhooks
 * package is installed, so that a skipped plugin already has its own message. It checks the
 * command and not a plugin id, because a user can rename an installed plugin or copy its folder.
 *
 * Only this number may leave the server: a saved webhook holds a URL and a token.
 */
export function savedWebhookProjects(home: Pick<Home, 'pluginsManifest'>, projects: readonly WorkspaceProject[]): number | undefined {
  const count = projects.filter(hasSavedWebhook).length;
  if (count === 0 || knownCliCommand('webhook') !== undefined || mayBeInstalled(home)) return undefined;
  return count;
}

/** The notice for a terminal, or undefined when none is due. Reads only. */
export async function terminalWebhooksNotice(home: Pick<Home, 'pluginsManifest' | 'workspaceConfig'>): Promise<string | undefined> {
  const projects = savedWebhookProjects(home, (await loadWorkspaceConfig(home.workspaceConfig)).projects);
  return projects === undefined ? undefined : savedWebhooksNotice(projects);
}
