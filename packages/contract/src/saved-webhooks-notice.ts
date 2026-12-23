/**
 * The one text of the notice for saved webhooks without the Webhooks plugin (ADR 0088 § 5): the
 * cockpit banner, `hsq serve` and `hsq webhook` all print it. It knows only the number of projects.
 *
 * No import, so the browser loads no schema for it.
 */
export const WEBHOOKS_PLUGIN_PACKAGE = '@hearsay-tools/squawk-plugin-webhooks';

export function savedWebhooksNotice(projects: number): string {
  const [have, them] = projects === 1 ? ['1 project has', 'it'] : [`${projects} projects have`, 'them'];
  return `Webhooks is now a plugin. ${have} saved webhooks, and Squawk sends nothing to ${them}. `
    + `On the host, run \`hsq plugins install ${WEBHOOKS_PLUGIN_PACKAGE}\`, then restart Squawk.`;
}
