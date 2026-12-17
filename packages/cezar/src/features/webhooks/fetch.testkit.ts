import { join } from 'node:path';
import { WEBHOOK_TRIGGERS } from '@open-mercato/cezar-contract/attention';
import type { RunStore } from '../../runs/store.ts';
import { setWebhookFetchOverride, webhookForStore } from './server-plugin.ts';
import { TaskWebhook, type TaskWebhookPayload } from './webhook.ts';

/**
 * Install a test `fetch` override for bundled webhook deliveries and test endpoints.
 * Call the returned function (or pass `undefined`) in `afterEach` to restore `globalThis.fetch`.
 */
export function useWebhookFetch(fetchImpl: typeof fetch | undefined): () => void {
  setWebhookFetchOverride(fetchImpl);
  return () => { setWebhookFetchOverride(undefined); };
}

/** Resolve once every webhook delivery currently queued for `store` has settled. */
export async function waitForWebhookIdle(store: RunStore): Promise<void> {
  await webhookForStore(store)?.idle();
}

export interface MonitoringWebhookProbe {
  readonly calls: TaskWebhookPayload[];
  idle(): Promise<void>;
  dispose(): void;
}

/** Attach a `TaskWebhook` recording every webhook state transition on `store` for monitoring-turn tests. */
export function createMonitoringWebhookProbe(store: RunStore, root: string): MonitoringWebhookProbe {
  const calls: TaskWebhookPayload[] = [];
  const hook = new TaskWebhook(store.lifecycle, store, {
    dataDir: join(root, '.ai/squawk'),
    dryRun: false,
    // Every state: these rows pin what a delivery says, not which states send one (#1356).
    resolveProject: async () => ({
      id: 'project',
      webhooks: [{ id: 'hook', name: 'Hook', url: 'https://example.test/hook', triggers: WEBHOOK_TRIGGERS }],
    }),
    origin: () => 'http://localhost',
    fetch: (async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    }) as typeof fetch,
  });
  return {
    calls,
    idle: () => hook.idle(),
    dispose: () => hook.dispose(),
  };
}
