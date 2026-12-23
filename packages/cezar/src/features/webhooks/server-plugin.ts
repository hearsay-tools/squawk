import type {
  HttpBundleRouteDefinition,
  HttpRouteContext,
  ServerHookDefinition,
  ServerPluginContext,
  ServerProjectStoreHandle,
} from '@hearsay-tools/squawk/plugin';
import { createAgentWebhooksRoutes, createProjectWebhooksRoutes } from './routes.ts';
import { readWebhooks, taskWebhooks } from './saved.ts';
import { TaskWebhook } from './webhook.ts';

interface StoreWebhookState {
  readonly hook: TaskWebhook;
  setOrigin(origin: string): void;
}

const storeWebhooks = new WeakMap<ServerProjectStoreHandle['store'], StoreWebhookState>();

/** The `TaskWebhook` attached to `store`, if any: a test awaits its `idle()`. */
export function webhookForStore(store: ServerProjectStoreHandle['store']): TaskWebhook | undefined {
  return storeWebhooks.get(store)?.hook;
}

function ensureStoreWebhook(project: ServerProjectStoreHandle): StoreWebhookState {
  const existing = storeWebhooks.get(project.store);
  if (existing) return existing;
  let origin: string | undefined;
  let markReady!: () => void;
  const ready = new Promise<void>((done) => { markReady = done; });
  const hook = new TaskWebhook(project.store, {
    async resolveProject() {
      const saved = await readWebhooks(project);
      return saved && { id: saved.id, webhooks: taskWebhooks(saved.webhooks) };
    },
    origin: () => origin,
    ready: () => ready,
  });
  const state: StoreWebhookState = {
    hook,
    setOrigin(next) {
      if (next.length > 0 || origin === undefined) origin = next;
      markReady();
    },
  };
  storeWebhooks.set(project.store, state);
  return state;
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
    void context.cockpitOrigin.then((origin) => { state.setOrigin(origin); });
  },
};

/** Project-scoped `/runs/:id/notify`, `/agent-webhooks` and `/agent-webhooks/:webhook`. */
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
    return createAgentWebhooksRoutes(async () => cachedOrigin ?? await Promise.race([server.cockpitOrigin, Promise.resolve(undefined)]));
  },
};

/** Workspace-scoped `/projects/:projectId/webhook(s)/*`. */
export const projectWebhooksHttpRoute: HttpBundleRouteDefinition = {
  kind: 'bundle',
  id: 'project-webhooks',
  scope: 'workspace',
  createRoutes(context) {
    const server = requireServerContext(context);
    return createProjectWebhooksRoutes({
      home: context.home,
      projects: server.projects,
      onChange(id) {
        server.workspaceEvents.emit('project-updated', { id });
        server.notifyCockpitTaskItemsChanged(id);
      },
    });
  },
};
