/**
 * The bundled GitHub forge (spec 2026-11-28-forge-plugin-seam, hearsay-tools/squawk#4475): serves
 * `github.com` remotes through `gh`. It registers through the plugin API only; nothing outside this
 * folder imports it. Without the folder, a `github.com` project has no forge and its PR features
 * hide.
 */
import type { SquawkPluginApi } from '@hearsay-tools/squawk/plugin';
import { githubForge } from './github-forge.ts';
import { workflowRunWait } from './workflow-run-wait.ts';
import { githubUnwatchedPrObligation } from './unwatched-pr-obligation.ts';

export { githubForge, githubUnwatchedPrObligation };

export default function setup(api: SquawkPluginApi): void {
  api.registerForge(githubForge);
  api.registerWaitKind(workflowRunWait);
  api.registerCompletionObligation(githubUnwatchedPrObligation);
}
