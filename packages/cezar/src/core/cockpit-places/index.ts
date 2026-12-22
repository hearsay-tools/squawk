import type {
  CockpitComponent,
  CockpitNavigationItem,
  CockpitNewTaskOption,
  CockpitPageAction,
  CockpitScreen,
  CockpitSettingsEmbeddedField,
  CockpitSettingsSection,
  CockpitTaskFilterItem,
  CockpitTaskItems,
  CockpitTaskRequest,
} from '@open-mercato/cezar-contract/cockpit-items';
import type { HttpRouteDefinition } from '../http-route-registry.ts';
import type { ServerPluginContext, ServerProjectHandle } from '../server-hook-registry.ts';
import {
  checkScreenEntity,
  COCKPIT_SCREEN_ENTITY_TIMEOUT_MS,
  cockpitComponentsRegistry,
  cockpitScreensRegistry,
  hostedAssetsHealth,
  lookupHostedAsset,
  prepareHostedAssets,
  type CockpitComponentDefinition,
  type CockpitHostedAsset,
  type CockpitScreenDefinition,
  type CockpitScreenEntityExists,
} from './hosted-assets.ts';
import {
  cockpitItemsRegistry,
  cockpitPageActionsRegistry,
  evaluateTaskLines,
  navigationAndActionsHealth,
  prepareNavigationAndActions,
  type CockpitNavigationDefinition,
  type CockpitPageActionDefinition,
  type CockpitTaskLineDefinition,
} from './navigation-and-actions.ts';
import {
  DEFAULT_COCKPIT_TIMEOUT_MS,
  freezeTaskSummary,
  type CockpitTaskInput,
  type CockpitTaskSummary,
} from './primitives.ts';
import {
  listNewTaskOptions,
  prepareRunHookPlaces,
  validateNewTaskOptions,
  type CockpitNewTaskOptionDefinition,
  type CockpitTranscriptEventDefinition,
} from './run-hooks-staging.ts';
import {
  newTaskOptionProviders,
  TaskOptionError,
  type NewTaskOptionProject,
} from './run-options.ts';
import {
  cockpitSettingsFieldsRegistry,
  cockpitSettingsSectionsRegistry,
  prepareSettings,
  resolveSettingsRouteAccess,
  settingsHealth,
  type CockpitSettingsFieldDefinition,
  type CockpitSettingsRouteAccess,
  type CockpitSettingsSectionDefinition,
  type MountedRouteRef,
} from './settings.ts';
import {
  COCKPIT_TASK_TAB_TIMEOUT_MS,
  cockpitTaskActionsRegistry,
  cockpitTaskBadgesRegistry,
  cockpitTaskTabsRegistry,
  dispatchTaskAction,
  evaluateTaskActions,
  evaluateTaskBadges,
  evaluateTaskTabs,
  prepareTaskDetail,
  startTaskTabWatches,
  type CockpitTaskActionDefinition,
  type CockpitTaskBadgeDefinition,
  type CockpitTaskTabDefinition,
} from './task-detail.ts';
import {
  cockpitTaskFiltersRegistry,
  cockpitTaskRowLabelsRegistry,
  createTaskListBatch,
  MAX_COCKPIT_TASK_FILTERS,
  prepareTaskListPlaces,
  taskFiltersHealth,
  type CockpitTaskFilterDefinition,
  type CockpitTaskListBatch,
  type CockpitTaskRowLabelDefinition,
  type CockpitTaskRowLabelOutput,
  type CockpitTaskRowLabelProject,
  type CockpitTaskRowLabelResolver,
  type CockpitTaskRunProjection,
} from './task-list.ts';
import { transcriptEventsById, transcriptEventsByType } from './transcript.ts';

export {
  COCKPIT_SCREEN_ENTITY_TIMEOUT_MS,
  COCKPIT_TASK_TAB_TIMEOUT_MS,
  MAX_COCKPIT_TASK_FILTERS,
  TaskOptionError,
  type CockpitComponentDefinition,
  type CockpitHostedAsset,
  type CockpitNavigationDefinition,
  type CockpitNewTaskOptionDefinition,
  type CockpitPageActionDefinition,
  type CockpitScreenDefinition,
  type CockpitScreenEntityExists,
  type CockpitSettingsFieldDefinition,
  type CockpitSettingsRouteAccess,
  type CockpitSettingsSectionDefinition,
  type CockpitTaskActionDefinition,
  type CockpitTaskBadgeDefinition,
  type CockpitTaskFilterDefinition,
  type CockpitTaskInput,
  type CockpitTaskLineDefinition,
  type CockpitTaskListBatch,
  type CockpitTaskRowLabelDefinition,
  type CockpitTaskRowLabelOutput,
  type CockpitTaskRowLabelProject,
  type CockpitTaskRowLabelResolver,
  type CockpitTaskRunProjection,
  type CockpitTaskSummary,
  type CockpitTaskTabDefinition,
  type CockpitTranscriptEventDefinition,
  type MountedRouteRef,
  type NewTaskOptionProject,
};

export type CockpitLinkChecker = (path: string, method?: string) => boolean;

/** Structurally matches `StagedPlugin` in `plugin/api.ts`; every array is optional for partial test staging. */
export interface StagedCockpitPlaces {
  readonly httpRoutes?: readonly HttpRouteDefinition[] | undefined;
  readonly cockpitScreens?: readonly CockpitScreenDefinition[] | undefined;
  readonly cockpitComponents?: readonly CockpitComponentDefinition[] | undefined;
  readonly cockpitSettingsSections?: readonly CockpitSettingsSectionDefinition[] | undefined;
  readonly cockpitSettingsFields?: readonly CockpitSettingsFieldDefinition[] | undefined;
  readonly cockpitNavigation?: readonly CockpitNavigationDefinition[] | undefined;
  readonly cockpitTaskLines?: readonly CockpitTaskLineDefinition[] | undefined;
  readonly cockpitTaskBadges?: readonly CockpitTaskBadgeDefinition[] | undefined;
  readonly cockpitTranscriptEvents?: readonly CockpitTranscriptEventDefinition[] | undefined;
  readonly cockpitTaskActions?: readonly CockpitTaskActionDefinition[] | undefined;
  readonly cockpitNewTaskOptions?: readonly CockpitNewTaskOptionDefinition[] | undefined;
  readonly cockpitTaskTabs?: readonly CockpitTaskTabDefinition[] | undefined;
  readonly cockpitTaskFilters?: readonly CockpitTaskFilterDefinition[] | undefined;
  readonly cockpitTaskRowLabels?: readonly CockpitTaskRowLabelDefinition[] | undefined;
  readonly cockpitPageActions?: readonly CockpitPageActionDefinition[] | undefined;
}

/** Structurally matches `PluginSetupOwner` in `plugin/api.ts`. */
export interface CockpitPlaceOwner {
  readonly bundledFeature?: string | undefined;
  readonly pluginName?: string | undefined;
}

export interface PrepareCockpitPlacesOptions {
  /** Overrides `import.meta.url.endsWith('.ts')` for source-checkout `.ts`/`.tsx` bundled entries. */
  readonly sourceCheckout?: boolean | undefined;
}

export interface LiveCockpitHealth {
  cockpitSettingsFields?: CockpitSettingsEmbeddedField[];
  cockpitSettingsSections?: CockpitSettingsSection[];
  navigation?: CockpitNavigationItem[];
  cockpitTaskFilters?: CockpitTaskFilterItem[];
  cockpitPageActions?: CockpitPageAction[];
}

export interface CockpitHealthSnapshot extends LiveCockpitHealth {
  cockpitScreens?: CockpitScreen[];
  cockpitComponents?: CockpitComponent[];
}

export type LiveCockpitHealthKey = keyof LiveCockpitHealth;

export interface CockpitPlacesOptions {
  /** Live env reader or fixed env map. Defaults to `() => process.env`; read on every call. */
  readonly env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv) | undefined;
  /** Confirms a plugin HTTP handler is mounted and unshadowed. Omit in in-process tests to skip HTTP shadowing filter. */
  readonly servesCockpitLink?: CockpitLinkChecker | undefined;
  /** Per-provider async timeout in ms. Defaults to `5_000`. */
  readonly timeoutMs?: number | undefined;
}

export interface CockpitPlaces {
  readonly sealed: boolean;
  /** Full cockpit health snapshot (static screens/components + live places). */
  health(): CockpitHealthSnapshot;
  /** Strips all live cockpit health keys from `cached` and overlays freshly evaluated values. */
  overlayHealth<T extends Record<string, unknown>>(cached: T): Omit<T, LiveCockpitHealthKey> & LiveCockpitHealth;
  /** Single task-view evaluator: freezes `run` once, filters route links, and runs async places in parallel. */
  taskView(project: ServerProjectHandle, run: CockpitTaskInput): Promise<CockpitTaskItems>;
  /** Dispatch one task action handler. */
  taskAction(
    project: ServerProjectHandle,
    run: CockpitTaskInput,
    actionId: string,
    request: CockpitTaskRequest,
  ): Promise<'ok' | 'missing' | 'failed'>;
  /** Start all enabled task-tab `watch` hooks for `project`; returns one idempotent disposer. */
  watchTaskTabs(project: ServerProjectHandle, context: ServerPluginContext): () => void;
  /** Prepare a task-list batch (or reuse an existing batch's row-label resolvers with fresh live active filters). */
  taskList(target?: CockpitTaskRowLabelProject | CockpitTaskListBatch): CockpitTaskListBatch;
  /** List visible new-task options for `project`. */
  listNewTaskOptions(project: NewTaskOptionProject): Promise<CockpitNewTaskOption[]>;
  /** Validate submitted `pluginOptions` on `POST /runs`. */
  validateNewTaskOptions(
    project: NewTaskOptionProject,
    options: Record<string, boolean> | undefined,
  ): Promise<{ error: string; status: 400 } | undefined>;
  /** Look up a sealed hosted screen or hosted panel asset bundle. */
  hostedAsset(kind: 'screen' | 'component', id: string): CockpitHostedAsset | undefined;
  /** Check whether a project screen sub-route entity exists; errors, timeouts, and unknown queries return `null`. */
  screenEntityExists(
    project: ServerProjectHandle,
    query: { readonly screenId: string; readonly path: string; readonly [param: string]: string | undefined },
  ): Promise<boolean | null>;
  /** Resolve settings-route policy and shadowing against already-mounted routes. */
  settingsRouteAccess(
    route: { readonly path: string; readonly method: string },
    earlierRoutes?: readonly MountedRouteRef[],
    settingsMiddleware?: ReadonlySet<unknown>,
  ): CockpitSettingsRouteAccess | undefined;
}

const ALL_REGISTRIES = [
  cockpitScreensRegistry,
  cockpitComponentsRegistry,
  cockpitSettingsSectionsRegistry,
  cockpitSettingsFieldsRegistry,
  cockpitItemsRegistry,
  cockpitPageActionsRegistry,
  cockpitTaskTabsRegistry,
  cockpitTaskActionsRegistry,
  cockpitTaskBadgesRegistry,
  cockpitTaskFiltersRegistry,
  cockpitTaskRowLabelsRegistry,
  newTaskOptionProviders,
  transcriptEventsById,
  transcriptEventsByType,
] as const;

const LIVE_HEALTH_KEY_MAP: Record<LiveCockpitHealthKey, true> = {
  cockpitSettingsFields: true,
  cockpitSettingsSections: true,
  navigation: true,
  cockpitTaskFilters: true,
  cockpitPageActions: true,
};
const LIVE_HEALTH_KEYS = Object.keys(LIVE_HEALTH_KEY_MAP) as readonly LiveCockpitHealthKey[];

/**
 * Validate and stage all Cockpit Places from one plugin setup, resolving cross-place ownership
 * (screens, hosted panels, HTTP routes) in dependency order. Throws synchronously with zero
 * mutations on any failure; call the returned `commit()` to publish atomically.
 */
export function prepareCockpitPlaces(
  staged: StagedCockpitPlaces,
  owner: CockpitPlaceOwner = {},
  options: PrepareCockpitPlacesOptions = {},
): () => void {
  const pluginName = owner.pluginName ?? owner.bundledFeature;
  const httpRoutes = staged.httpRoutes ?? [];
  const assets = prepareHostedAssets(
    staged.cockpitScreens ?? [],
    staged.cockpitComponents ?? [],
    owner.bundledFeature,
    options.sourceCheckout,
    pluginName,
  );
  const pages = assets.screens.filter(screen => screen.scope === 'project').map(screen => screen.route);
  const getPaths = new Set(httpRoutes.flatMap(route => route.kind !== 'bundle' && route.method === 'GET' ? [route.path] : []));

  const commitNavAndActions = prepareNavigationAndActions(
    staged.cockpitNavigation ?? [],
    staged.cockpitTaskLines ?? [],
    staged.cockpitPageActions ?? [],
    getPaths,
    assets.screens,
    pages,
    pluginName,
  );
  const commitTaskDetail = prepareTaskDetail(
    staged.cockpitTaskTabs ?? [],
    staged.cockpitTaskActions ?? [],
    staged.cockpitTaskBadges ?? [],
    getPaths,
    pages,
    id => assets.ownsComponent(id, 'task-dialog'),
    pluginName,
  );
  const commitTaskList = prepareTaskListPlaces(
    staged.cockpitTaskFilters ?? [],
    staged.cockpitTaskRowLabels ?? [],
    pluginName,
  );
  const commitRunHooks = prepareRunHookPlaces(
    staged.cockpitNewTaskOptions ?? [],
    staged.cockpitTranscriptEvents ?? [],
    owner.bundledFeature,
    pluginName,
  );
  const commitSettings = prepareSettings(
    staged.cockpitSettingsSections ?? [],
    staged.cockpitSettingsFields ?? [],
    httpRoutes,
    assets.ownsComponent,
    pluginName,
  );

  return () => {
    assets.commit();
    commitNavAndActions();
    commitTaskDetail();
    commitTaskList();
    commitRunHooks();
    commitSettings();
  };
}

/** Seal all 14 Cockpit Place registries atomically at runtime boot. */
export function sealCockpitPlaces(): void {
  for (const registry of ALL_REGISTRIES) registry.seal();
}

function liveHealth(
  servesCockpitLink: CockpitLinkChecker | undefined,
  env: NodeJS.ProcessEnv,
): LiveCockpitHealth {
  return {
    ...settingsHealth(servesCockpitLink, env),
    ...navigationAndActionsHealth(servesCockpitLink, env),
    ...taskFiltersHealth(env),
  };
}

/** Create a bound Cockpit Places handle reading from the sealed process-wide registries. */
export function createCockpitPlaces(options: CockpitPlacesOptions = {}): CockpitPlaces {
  const { servesCockpitLink, timeoutMs = DEFAULT_COCKPIT_TIMEOUT_MS } = options;
  const readEnv = typeof options.env === 'function'
    ? options.env
    : options.env !== undefined
      ? () => options.env as NodeJS.ProcessEnv
      : () => process.env;

  return {
    get sealed(): boolean {
      return ALL_REGISTRIES.every(registry => registry.isSealed());
    },

    health(): CockpitHealthSnapshot {
      return {
        ...hostedAssetsHealth(),
        ...liveHealth(servesCockpitLink, readEnv()),
      };
    },

    overlayHealth<T extends Record<string, unknown>>(cached: T): Omit<T, LiveCockpitHealthKey> & LiveCockpitHealth {
      const copy: Record<string, unknown> = { ...cached };
      for (const key of LIVE_HEALTH_KEYS) delete copy[key];
      return {
        ...(copy as Omit<T, LiveCockpitHealthKey>),
        ...liveHealth(servesCockpitLink, readEnv()),
      };
    },

    async taskView(project: ServerProjectHandle, run: CockpitTaskInput): Promise<CockpitTaskItems> {
      const env = readEnv();
      const summary = freezeTaskSummary(run);
      const lines = evaluateTaskLines(summary, env, servesCockpitLink);
      const [tabGroups, actions, badges] = await Promise.all([
        evaluateTaskTabs(project, summary, env, servesCockpitLink, timeoutMs),
        evaluateTaskActions(project, summary, env, timeoutMs),
        evaluateTaskBadges(project, summary, env, timeoutMs),
      ]);
      return { lines, tabGroups, actions, badges };
    },

    taskAction(project, run, actionId, request) {
      return dispatchTaskAction(project, freezeTaskSummary(run), actionId, request, readEnv(), timeoutMs);
    },

    watchTaskTabs(project, context) {
      return startTaskTabWatches(project, context, readEnv());
    },

    taskList(target) {
      return createTaskListBatch(target, readEnv());
    },

    listNewTaskOptions(project) {
      return listNewTaskOptions(project, readEnv(), timeoutMs);
    },

    validateNewTaskOptions(project, pluginOptions) {
      return validateNewTaskOptions(project, pluginOptions, readEnv(), timeoutMs);
    },

    hostedAsset(kind, id) {
      return lookupHostedAsset(kind, id);
    },

    screenEntityExists(project, query) {
      return checkScreenEntity(project, query, readEnv(), timeoutMs);
    },

    settingsRouteAccess(route, earlierRoutes, settingsMiddleware) {
      return resolveSettingsRouteAccess(route, earlierRoutes, settingsMiddleware);
    },
  };
}
