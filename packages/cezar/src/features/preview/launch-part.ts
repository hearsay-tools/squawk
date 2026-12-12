import type { LaunchPartDefinition } from '../../core/launch-registry.ts';
import { productEnvEntries } from '../../core/product-env.ts';
import { previewCdpUrl, previewRunContext } from './agent-address.ts';
import { previewRuntime } from './runtime.ts';

/**
 * The agent's preview browser address (hearsay-tools/cezarion#784, spec
 * 2026-10-26-preview-agent-cdp): `CEZ_PREVIEW_CDP_URL` / `HSQ_PREVIEW_CDP_URL` for one session,
 * only with a Preview host, a bound cockpit origin (none under `hsq run`) and a worktree. The grant
 * ends with the session's tools, a failed launch or a late launch after cancellation, which closes
 * the agent's browser sockets. Nothing starts until the agent connects.
 */
export const previewLaunchPart: LaunchPartDefinition = {
  id: 'preview:cdp-address',
  order: 50,
  contribute({ runId, dataDir, store, cockpit }) {
    const host = previewRuntime()?.host;
    const worktreePath = store?.getRun(runId)?.worktreePath;
    // A checkout that is gone or under removal gets no address.
    if (!host || !cockpit?.origin || !store || !worktreePath || !host.admits({ runId, worktreePath, store })) return undefined;
    const grant = host.grantAgent(runId, () => previewRunContext(store, dataDir, runId));
    const url = previewCdpUrl(cockpit.origin, grant.token);
    if (!url) {
      grant.revoke();
      return undefined;
    }
    return { env: productEnvEntries('PREVIEW_CDP_URL', url), revoke: grant.revoke, endsWithSession: true };
  },
};
