import { randomUUID } from 'node:crypto';
import { CORE_SESSION_CREDENTIAL_PART_ID, type LaunchPartContext, type LaunchPartContribution, type LaunchPartDefinition, type LaunchRunSnapshot } from './launch-registry.ts';
import { productEnvEntries } from './product-env.ts';
import { isLoopbackSessionUrl } from './session-transport.ts';

/** Whether a launching run needs a bearer session credential (worker, switches on, receipts or open requests). */
export function needsSessionCredential(run: LaunchRunSnapshot): boolean {
  return run.delegationRole === 'worker' || run.allowWorkers || run.allowMessaging || run.hasReceipts || run.hasOpenCompletionRequests;
}

/**
 * Core session credential launch part (`order: 1`, before feature parts so `delegation:instructions`
 * at `order: 5` and ADR 0072 feature parts at `10/20/30/40` preserve the shipped system prompt
 * order and see the resolved session env).
 */
export const coreSessionCredentialLaunchPart: LaunchPartDefinition = {
  id: CORE_SESSION_CREDENTIAL_PART_ID,
  order: 1,
  contribute(context: LaunchPartContext): LaunchPartContribution | undefined {
    const { session, run, projectId } = context;
    if (!session || !run || run.delegationRole === 'invalid') return undefined;
    if (!isLoopbackSessionUrl(session.url)) throw new Error('Invalid session endpoint');
    // hearsay-tools/cezarion#2784: with both switches off, no worker receipt (a deleted worker's
    // counts) and no open request, the session gets no credential; it keeps the governed-session
    // cross-session controls (runner-specific, D1). The endpoint alone marks it as a
    // controller-bound session, so `hsq discover` refuses instead of falling back to the cockpit.
    if (!needsSessionCredential(run)) {
      return {
        restrictCrossSessionMessaging: true,
        env: productEnvEntries('DELEGATION_URL', session.url),
      };
    }
    // Root authority is durable before a token exists. The switches never edit it: they are read per call.
    if (run.delegationRole === undefined) context.ensureRootDelegation?.();
    const effectiveProjectId = projectId ?? context.cockpit?.projectId ?? 'default';
    const generation = randomUUID();
    const token = session.issueCredential(effectiveProjectId, run.id, generation);
    try {
      session.registerSessionSecret(token);
    } catch (error) {
      session.revokeCredential(run.id, generation);
      throw error;
    }
    return {
      restrictCrossSessionMessaging: true,
      env: {
        ...productEnvEntries('DELEGATION_URL', session.url),
        ...productEnvEntries('DELEGATION_TOKEN', token),
      },
      revoke: () => session.revokeCredential(run.id, generation),
    };
  },
};
