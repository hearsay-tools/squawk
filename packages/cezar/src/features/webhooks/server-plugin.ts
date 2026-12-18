import type {
  HttpBundleRouteDefinition,
  HttpRouteContext,
  ServerHookDefinition,
  ServerPluginContext,
  ServerProjectStoreHandle,
} from '@hearsay-tools/squawk/plugin';
import type { RunStore } from '../../runs/store.ts';
import { taskWebhooks } from '../../workspace/webhooks.ts';
import { createAgentWebhooksRoutes, createProjectWebhooksRoutes } from './routes.ts';
import { registryEntry, TaskWebhook, type TaskWebhookTarget } from './webhook.ts';

interface StoreWebhookState {
  readonly hook: TaskWebhook;
  origin: string | undefined;
  readonly ready: Promise<void>;
  setOrigin(origin: string): void;
}

const storeWebhooks = new WeakMap<RunStore, StoreWebhookState>();

let webhookFetchOverride: typeof fetch | undefined;

/** Test seam owned by the webhooks feature: overrides `fetch` for webhook deliveries. */
export function setWebhookFetchOverride(fetchImpl: typeof fetch | undefined): void {
  webhookFetchOverride = fetchImpl;
}

const dynamicFetch: typeof fetch = (...args) => (webhookFetchOverride ?? globalThis.fetch)(...args);

/** Return the `TaskWebhook` attached to `store`, if any (used by feature testkits to await `idle()`). */
export function webhookForStore(store: RunStore): TaskWebhook | undefined {
  return storeWebhooks.get(store)?.hook;
}

async function resolveProjectWebhooks(project: ServerProjectStoreHandle): Promise<{ id: string; webhooks: TaskWebhookTarget[] } | undefined> {
  const entry = await registryEntry(project.id, project.root, project.home);
  return entry ? { id: entry.id, webhooks: taskWebhooks(entry) } : undefined;
}

function ensureStoreWebhook(project: ServerProjectStoreHandle): StoreWebhookState {
  const existing = storeWebhooks.get(project.store);
  if (existing) return existing;
  let markReady!: () => void;
  const ready = new Promise<void>((done) => { markReady = done; });
  const state: StoreWebhookState = {
    hook: undefined as unknown as TaskWebhook,
    origin: undefined,
    ready,
    setOrigin(nextOrigin: string) {
      if (nextOrigin.length > 0 || state.origin === undefined) state.origin = nextOrigin;
      markReady();
    },
  };
  const hook = new TaskWebhook(project.store.lifecycle, project.store, {
    resolveProject: () => resolveProjectWebhooks(project),
    origin: () => state.origin,
    ready: () => state.ready,
    dataDir: project.dataDir,
    fetch: dynamicFetch,
  });
  const attached: StoreWebhookState = Object.assign(state, { hook });
  storeWebhooks.set(project.store, attached);
  return attached;
}

function bindOrigin(state: StoreWebhookState, cockpitOrigin: Promise<string>): void {
  void cockpitOrigin.then((origin) => { state.setOrigin(origin); });
}

function requireServerContext(context: HttpRouteContext): ServerPluginContext {
  if (!context.server) throw new Error('HTTP routes: webhooks bundle requires server plugin context.');
  return context.server;
}

/**
 * Attaches one `TaskWebhook` per served store in `onProjectStoreOpened` (before recovery) and
 * releases queued deliveries once `context.cockpitOrigin` resolves.
 */
export const webhooksServerHook: ServerHookDefinition = {
  id: 'webhooks',
  onProjectStoreOpened(project) {
    ensureStoreWebhook(project);
  },
  onProjectContextBuilt(project, context) {
    const state = ensureStoreWebhook(project);
    bindOrigin(state, context.cockpitOrigin);
  },
};

/** Project-scoped `/agent-webhooks` and `/agent-webhooks/:webhook` HTTP route bundle. */
export const agentWebhooksHttpRoute: HttpBundleRouteDefinition = {
  kind: 'bundle',
  id: 'agent-webhooks',
  scope: 'project',
  createRoutes(context) {
    const server = requireServerContext(context);
    let cachedOrigin: string | undefined;
    void server.cockpitOrigin.then((resolved) => {
      if (resolved.length > 0 || cachedOrigin === undefined) cachedOrigin = resolved;
    });
    const resolveOrigin = async (): Promise<string | undefined> => {
      if (cachedOrigin !== undefined) return cachedOrigin;
      return await Promise.race([server.cockpitOrigin, Promise.resolve(undefined)]);
    };
    return createAgentWebhooksRoutes({ home: context.home, resolveOrigin, fetch: dynamicFetch });
  },
};

/** Workspace-scoped `/projects/:projectId/webhook(s)/*` HTTP route bundle. */
export const projectWebhooksHttpRoute: HttpBundleRouteDefinition = {
  kind: 'bundle',
  id: 'project-webhooks',
  scope: 'workspace',
  createRoutes(context) {
    const server = requireServerContext(context);
    return createProjectWebhooksRoutes({
      home: context.home, projects: server.projects, fetch: dynamicFetch,
      onChange(id) {
        server.workspaceEvents.emit('project-updated', { id });
        server.notifyCockpitTaskItemsChanged(id);
      },
    });
  },
};
