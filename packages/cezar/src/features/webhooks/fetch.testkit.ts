import { TASK_STATES } from '@hearsay-tools/squawk/plugin/contract/attention-constants';
import type { ServerProjectStoreHandle } from '@hearsay-tools/squawk/plugin';
import { webhookForStore } from './server-plugin.ts';
import { TaskWebhook, type TaskWebhookPayload } from './webhook.ts';

type Store = ServerProjectStoreHandle['store'];

/** Resolves when every delivery queued for `store` settled. */
export async function waitForWebhookIdle(store: Store): Promise<void> {
  await webhookForStore(store)?.idle();
}

export interface MonitoringWebhookProbe {
  readonly calls: TaskWebhookPayload[];
  idle(): Promise<void>;
  dispose(): void;
}

/** Records what one endpoint that takes every state receives from `store`. */
export function createMonitoringWebhookProbe(store: Store): MonitoringWebhookProbe {
  const calls: TaskWebhookPayload[] = [];
  const hook = new TaskWebhook(store, {
    dryRun: false,
    resolveProject: async () => ({
      id: 'project',
      webhooks: [{ id: 'hook', name: 'Hook', url: 'https://example.test/hook', triggers: TASK_STATES }],
    }),
    origin: () => 'http://localhost',
    fetch: async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)) as TaskWebhookPayload);
      return new Response(null, { status: 204 });
    },
  });
  return { calls, idle: () => hook.idle(), dispose: () => hook.dispose() };
}
