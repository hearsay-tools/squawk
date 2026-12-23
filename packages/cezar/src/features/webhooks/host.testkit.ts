import type { ServerProjectStoreHandle, SquawkPluginApi } from '@hearsay-tools/squawk/plugin';
import { createPluginTestHost, type PluginTestRunEvent } from '@hearsay-tools/squawk/plugin/test';
import setup from './index.ts';
import { notifyOption } from './new-task-option.ts';
import { webhookForStore } from './server-plugin.ts';
import { webhookTranscript } from './transcript.ts';

type Store = ServerProjectStoreHandle['store'];
type Run = NonNullable<ReturnType<Store['getRun']>>;
type Wait = NonNullable<Run['waits']>[number];
export type RunPatch = Partial<Omit<Run, 'id'>>;

/** The task option alone, so that a test attaches its own `TaskWebhook` to the store. */
export function withoutDeliveries(api: SquawkPluginApi): void {
  api.registerCockpitNewTaskOption(notifyOption);
  api.registerCockpitTranscriptEvent(webhookTranscript);
}

/** A project of the plugin test host with its store, and the calls the tests repeat. */
export async function openWebhookHost(keys: Readonly<Record<string, unknown>> = {}, plugin: (api: SquawkPluginApi) => void = setup) {
  let opened: ServerProjectStoreHandle | undefined;
  const host = await createPluginTestHost(api => {
    plugin(api);
    api.registerServerHook({ id: 'test-probe', onProjectStoreOpened(project) { opened = project; } });
  });
  const { id } = await host.createProject();
  await host.setProjectKeys(keys);
  const { store } = opened!;
  return {
    host,
    project: opened!,
    store,
    /** The path of a project-scoped route. */
    scoped: (path: string) => `/api/v1/p/${id}${path}`,
    /** The path of a settings route. */
    settings: (path: string) => `/api/v1/projects/${id}${path}`,
    async send(path: string, method = 'GET', body?: unknown) {
      const response = await host.request(path, {
        method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    },
    /** One store write that a test needs and the host does not make, such as a wait or a full set of options. */
    write: (runId: string, patch: RunPatch) => (store.updateRun as (runId: string, patch: RunPatch) => Run | undefined).call(store, runId, patch)!,
    /** Resolves when every queued delivery settled. */
    idle: async () => { await webhookForStore(store)?.idle(); },
    close: () => host.close(),
  };
}
export type WebhookHost = Awaited<ReturnType<typeof openWebhookHost>>;

/** The private evidence of the thread lines, in order. */
export function evidence(events: readonly PluginTestRunEvent[], type?: string): Array<Record<string, unknown>> {
  return events
    .filter(event => event.type === 'cockpit.note' && event.evidence)
    .map(event => event.evidence as Record<string, unknown>)
    .filter(item => type === undefined || item.type === type);
}

const KIND = { pr: 'pr', task: 'task', human: 'human' } as const;
const VIA = { ask: 'squawk_ask', wait: 'squawk_wait', workers: 'cez-worker-wait' } as const;
const AGENT = 'agent' as const;
const OPEN = 'open' as const;
const LATER = '2026-09-05T00:30:00.000Z';
let ids = 0;
const nextId = () => `f0000000-0000-4000-8000-${(++ids).toString(16).padStart(12, '0')}`;
const wait = () => ({ id: nextId(), source: AGENT, phase: OPEN, turnId: 'turn-1', registeredAt: '2026-09-05T00:00:00.000Z' });

export const checksWait = (): Wait => ({
  ...wait(), kind: KIND.pr, via: VIA.wait, deadline: LATER, prUrl: 'https://github.com/o/r/pull/12', repository: 'o/r', prNumber: 12,
  headSha: 'a'.repeat(40), generation: 'gen-1', timeoutSeconds: 1800, until: 'checks', wakeOnConflict: true,
});
/** A question with no card, as a task saved by an earlier Squawk can hold. */
export const questionWait = (): Wait => ({ ...wait(), kind: KIND.human, via: VIA.ask });
export const taskWait = (relation: 'supervised' | 'peer'): Wait => ({
  ...wait(), kind: KIND.task, via: relation === 'peer' ? VIA.wait : VIA.workers, deadline: LATER, timeoutSeconds: 600, ids: [nextId()], mode: 'any',
  for: relation === 'peer' ? ['message', 'settled'] : ['settled'], relation, revisions: [], outcomes: [],
});
