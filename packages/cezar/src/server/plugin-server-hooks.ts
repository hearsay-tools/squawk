import type { Hono } from 'hono';
import {
  registeredServerHooks,
  serverHooksSealed,
  type ServeBootContext,
  type ServerHookDefinition,
  type ServerUpgradeContext,
  type ServerUpgradeRoute,
  type ServerUpgradeRoutes,
  type ServerPluginContext,
  type ServerProjectHandle,
  type ServerProjectStoreHandle,
  type ServerStartContext,
} from '../core/server-hook-registry.ts';
import type { RunStore } from '../runs/store.ts';
import { pluginLoadReport } from '../plugin/loader.ts';
import { upgradeRouteCollision } from './upgrade-router.ts';

export interface ServerAppLifecycle {
  onServerStart(start: ServerStartContext): void;
  onServerStop(): void;
}

const lifecycles = new WeakMap<Hono, ServerAppLifecycle>();

/** Attach a server-hook lifecycle handle to an app instance without altering `AppType`. */
export function attachServerAppLifecycle(app: Hono, lifecycle: ServerAppLifecycle): void {
  lifecycles.set(app, lifecycle);
}

/** Retrieve the server-hook lifecycle handle attached to an app created by `createApp`. */
export function serverAppLifecycle(app: Hono): ServerAppLifecycle | undefined {
  return lifecycles.get(app);
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return 'a thrown value with no string form';
  }
}

function bundledServerHookIds(): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const plugin of pluginLoadReport().loaded) {
    if (plugin.source !== 'bundled') continue;
    for (const id of plugin.contributions.serverHooks) ids.add(id);
  }
  return ids;
}

function isReadonlyMap(value: unknown): value is ReadonlyMap<unknown, unknown> {
  if (value instanceof Map) return true;
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return false;
  const candidate = value as Record<PropertyKey, unknown>;
  return typeof candidate.size === 'number'
    && typeof candidate.get === 'function'
    && typeof candidate.has === 'function'
    && typeof candidate.entries === 'function'
    && typeof candidate[Symbol.iterator] === 'function';
}

function consumeThenable(value: unknown, hookId: string, phase: string): void {
  if ((typeof value === 'object' || typeof value === 'function') && value !== null && typeof (value as PromiseLike<unknown>).then === 'function') {
    // Consume any rejection from a plain-JS plugin that returned a Promise from a synchronous hook.
    void Promise.resolve(value).catch(() => undefined);
    throw new Error(`Server hook '${hookId}' ${phase} must be synchronous.`);
  }
}

interface HookRunOptions {
  serverHooks?: readonly ServerHookDefinition[] | undefined;
  warn?: ((line: string) => void) | undefined;
  /** Hook ids whose failure fails the phase. Default: the bundled plugins' hooks this process loaded. */
  bundledIds?: ReadonlySet<string> | undefined;
}

/** Run `fn` for each hook that has it. A bundled hook's failure throws; a host hook's warns. */
function eachHook(options: HookRunOptions, phase: string, has: (hook: ServerHookDefinition) => boolean, fn: (hook: ServerHookDefinition) => void): void {
  const hooks = options.serverHooks ?? (serverHooksSealed() ? registeredServerHooks() : []);
  const bundledIds = options.bundledIds ?? bundledServerHookIds();
  const warn = options.warn ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  for (const hook of hooks) {
    if (!has(hook)) continue;
    try {
      fn(hook);
    } catch (error) {
      if (bundledIds.has(hook.id)) throw error;
      warn(`[hsq] plugin server hook "${hook.id}" failed in ${phase}: ${errorText(error)}`);
    }
  }
}

/** What a serve process started through `onServeBoot`; `close` runs every `onServeClose` once. */
export interface ServeHooks {
  close(): Promise<void>;
}

/**
 * Early shared startup (`onServeBoot`): call once per serve process, after the listener binds and
 * before any project store opens or any manager recovers. `close` awaits every `onServeClose`; a
 * failure in one never skips the others. A second `close` joins the first. A host hook whose boot
 * throws is warned about and never closed. When a bundled hook throws, the boot fails: the close of
 * every hook already booted, and of the failing one, has started before the error surfaces.
 * `onHandle` receives the handle before the first hook boots, so an async caller can await that
 * rollback; a synchronous caller only starts it.
 */
export function bootServeHooks(context: ServeBootContext, options: HookRunOptions & { onHandle?: ((hooks: ServeHooks) => void) | undefined } = {}): ServeHooks {
  const booted: ServerHookDefinition[] = [];
  let closing: Promise<void> | undefined;
  const hooks: ServeHooks = {
    close() {
      // Each close starts now, in this call: a failed boot's rollback has begun before the error
      // surfaces, so a retry never finds the failed hook's state still live.
      closing ??= Promise.allSettled(booted.map(hook => {
        try { return Promise.resolve(hook.onServeClose?.()); } catch (error) { return Promise.reject(error); }
      })).then(() => undefined);
      return closing;
    },
  };
  options.onHandle?.(hooks);
  let current: ServerHookDefinition | undefined;
  try {
    eachHook(options, 'onServeBoot', hook => hook.onServeBoot !== undefined || hook.onServeClose !== undefined, hook => {
      current = hook;
      if (hook.onServeBoot) consumeThenable(hook.onServeBoot(context), hook.id, 'onServeBoot');
      booted.push(hook);
    });
  } catch (error) {
    // Only a bundled hook's failure reaches here: it may have started part of its work.
    if (current && !booted.includes(current)) booted.push(current);
    void hooks.close();
    throw error;
  }
  return hooks;
}

function closeRouteSet(set: ServerUpgradeRoutes): void {
  try { set.close(); } catch { /* every other set still closes */ }
}

/**
 * The upgrade routes every hook adds, for the server's one upgrade router; `close` closes each set.
 * A set whose patterns overlap `reserved` (core routes) or an earlier set is refused and closed:
 * a bundled hook's refusal or failure fails the collection after every set already built is
 * closed; a host hook's is a warning. `close` closes each set once, however often it is called.
 */
export function collectUpgradeRoutes(context: ServerUpgradeContext, options: HookRunOptions & { reserved?: readonly string[] | undefined } = {}): { routes: ServerUpgradeRoute[]; close(): void } {
  const sets: ServerUpgradeRoutes[] = [];
  // A restart closes the routes and then the server's 'close' closes them again: each set closes once.
  let closed = false;
  const closeAll = () => {
    if (closed) return;
    closed = true;
    for (const set of sets) closeRouteSet(set);
  };
  try {
    eachHook(options, 'upgradeRoutes', hook => hook.upgradeRoutes !== undefined, hook => {
      const set = hook.upgradeRoutes!(context);
      consumeThenable(set, hook.id, 'upgradeRoutes');
      if (!set) return;
      const collision = upgradeRouteCollision(set.routes, [...(options.reserved ?? []), ...sets.flatMap(other => other.routes.flatMap(route => route.paths))]);
      if (collision) {
        closeRouteSet(set);
        throw new Error(collision);
      }
      sets.push(set);
    });
  } catch (error) {
    closeAll();
    throw error;
  }
  return { routes: sets.flatMap(set => [...set.routes]), close: closeAll };
}

const notifiedStores = new WeakMap<RunStore, WeakSet<ServerHookDefinition>>();

export interface NotifyProjectStoreOpenedOptions {
  serverHooks?: readonly ServerHookDefinition[] | undefined;
  warn?: ((line: string) => void) | undefined;
}

/**
 * Notify registered server hooks that a served project's run store opened (before recovery).
 * Fires at most once per `(store, hook)` pair so calls from boot, `prepareManager`, and
 * `createApp` never double-attach a subscriber to the same store.
 */
export function notifyProjectStoreOpened(
  project: ServerProjectStoreHandle,
  options: NotifyProjectStoreOpenedOptions = {},
): void {
  const hooks = options.serverHooks ?? (serverHooksSealed() ? registeredServerHooks() : []);
  const bundledIds = bundledServerHookIds();
  const warn = options.warn ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  let seen = notifiedStores.get(project.store);
  if (!seen) {
    seen = new WeakSet<ServerHookDefinition>();
    notifiedStores.set(project.store, seen);
  }
  for (const hook of hooks) {
    if (!hook.onProjectStoreOpened || seen.has(hook)) continue;
    seen.add(hook);
    try {
      const result = hook.onProjectStoreOpened(project);
      consumeThenable(result, hook.id, 'onProjectStoreOpened');
    } catch (error) {
      if (bundledIds.has(hook.id)) throw error;
      warn(`[hsq] plugin server hook "${hook.id}" failed in onProjectStoreOpened: ${errorText(error)}`);
    }
  }
}

export interface ServerPluginHost {
  readonly context: ServerPluginContext;
  runOnAppCreated(): void;
  runOnProjectStoreOpened(project: ServerProjectStoreHandle): void;
  runOnProjectContextBuilt(project: ServerProjectHandle): void;
  runOnProjectContextDisposed(project: ServerProjectHandle): void;
  runOnServerStart(start: ServerStartContext): void;
  runOnServerStop(): void;
  collectRunSearchLabels(project: ServerProjectHandle): Map<string, string>;
}

export interface CreateServerPluginHostInput {
  context: ServerPluginContext;
  serverHooks?: readonly ServerHookDefinition[] | undefined;
  warn?: ((line: string) => void) | undefined;
}

/**
 * Orchestrates registered `ServerHookDefinition`s for one `createApp` / `startServer` instance.
 * Bundled feature hooks fail closed; non-bundled (host) hooks are isolated with a stderr warning
 * so a broken host extension never aborts cockpit startup or tears down unrelated projects.
 */
export function createServerPluginHost(input: CreateServerPluginHostInput): ServerPluginHost {
  const hooks = input.serverHooks ?? (serverHooksSealed() ? registeredServerHooks() : []);
  const bundledIds = bundledServerHookIds();
  const warn = input.warn ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  let stopped = false;

  const invokeSync = <T>(hook: ServerHookDefinition, phase: string, fn: () => T): T | undefined => {
    try {
      const result = fn();
      consumeThenable(result, hook.id, phase);
      return result;
    } catch (error) {
      if (bundledIds.has(hook.id)) throw error;
      warn(`[hsq] plugin server hook "${hook.id}" failed in ${phase}: ${errorText(error)}`);
      return undefined;
    }
  };

  return {
    context: input.context,

    runOnAppCreated(): void {
      for (const hook of hooks) {
        if (!hook.onAppCreated) continue;
        invokeSync(hook, 'onAppCreated', () => hook.onAppCreated!(input.context));
      }
    },

    runOnProjectStoreOpened(project: ServerProjectStoreHandle): void {
      notifyProjectStoreOpened(project, { serverHooks: hooks, warn });
    },

    runOnProjectContextBuilt(project: ServerProjectHandle): void {
      for (const hook of hooks) {
        if (!hook.onProjectContextBuilt) continue;
        invokeSync(hook, 'onProjectContextBuilt', () => hook.onProjectContextBuilt!(project, input.context));
      }
    },

    runOnProjectContextDisposed(project: ServerProjectHandle): void {
      for (const hook of hooks) {
        if (!hook.onProjectContextDisposed) continue;
        invokeSync(hook, 'onProjectContextDisposed', () => hook.onProjectContextDisposed!(project, input.context));
      }
    },

    runOnServerStart(start: ServerStartContext): void {
      for (const hook of hooks) {
        if (!hook.onServerStart) continue;
        try {
          const result = hook.onServerStart(input.context, start);
          if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
            void Promise.resolve(result).catch((error: unknown) => {
              warn(`[hsq] plugin server hook "${hook.id}" failed in onServerStart: ${errorText(error)}`);
            });
          }
        } catch (error) {
          if (bundledIds.has(hook.id)) throw error;
          warn(`[hsq] plugin server hook "${hook.id}" failed in onServerStart: ${errorText(error)}`);
        }
      }
    },

    runOnServerStop(): void {
      if (stopped) return;
      stopped = true;
      for (const hook of hooks) {
        if (!hook.onServerStop) continue;
        invokeSync(hook, 'onServerStop', () => hook.onServerStop!(input.context));
      }
      const boot = input.context.projects.boot;
      if (boot) {
        for (const hook of hooks) {
          if (!hook.onProjectContextDisposed) continue;
          invokeSync(hook, 'onProjectContextDisposed', () => hook.onProjectContextDisposed!(boot, input.context));
        }
      }
    },

    collectRunSearchLabels(project: ServerProjectHandle): Map<string, string> {
      const merged = new Map<string, string>();
      for (const hook of hooks) {
        if (!hook.runSearchLabels) continue;
        invokeSync(hook, 'runSearchLabels', () => {
          const labels: unknown = hook.runSearchLabels!(project, input.context);
          if (labels === undefined) return undefined;
          if ((typeof labels === 'object' || typeof labels === 'function') && labels !== null && typeof (labels as PromiseLike<unknown>).then === 'function') {
            return labels;
          }
          if (!isReadonlyMap(labels)) {
            throw new Error(`Server hook '${hook.id}' runSearchLabels must return a ReadonlyMap or undefined.`);
          }
          for (const entry of labels.entries()) {
            if (!Array.isArray(entry) || entry.length < 2) continue;
            const [id, label] = entry;
            if (typeof id === 'string' && typeof label === 'string') merged.set(id, label);
          }
          return undefined;
        });
      }
      return merged;
    },
  };
}
