import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import {
  cockpitComponentSchema,
  cockpitScreenSchema,
  type CockpitComponent,
  type CockpitScreen,
  type CockpitScreenSubRoute,
} from '@open-mercato/cezar-contract/cockpit-items';
import { createKeyedRegistry, detachedChecksActive, runPluginSeamAsync, warnPluginOnce, withPluginTimeout } from '../registry.ts';
import type { ServerProjectHandle } from '../server-hook-registry.ts';
import { COCKPIT_PLACES_BOOT_HINT, DEFAULT_COCKPIT_TIMEOUT_MS } from './primitives.ts';

export const COCKPIT_SCREEN_ENTITY_TIMEOUT_MS = DEFAULT_COCKPIT_TIMEOUT_MS;

export type CockpitScreenEntityExists = (
  project: ServerProjectHandle,
  params: Readonly<Record<string, string>>,
  env: NodeJS.ProcessEnv,
) => boolean | null | Promise<boolean | null>;

export interface CockpitHostedAsset {
  readonly entryPath: string;
  readonly stylePath?: string | undefined;
}

const regularFileSchema = z.string().refine(
  path => isAbsolute(path) && statSync(path, { throwIfNoEntry: false })?.isFile(),
  'expected an absolute regular file',
);

const screenDefinitionSchema = cockpitScreenSchema.omit({ entryUrl: true, styleUrl: true }).extend({
  scope: cockpitScreenSchema.shape.scope.default('project'),
  entryPath: regularFileSchema,
  stylePath: regularFileSchema.regex(/\.css$/).optional(),
  entityExists: z.custom<CockpitScreenEntityExists>(value => typeof value === 'function', 'expected entityExists function').optional(),
}).superRefine((value, ctx) => {
  const needsEntityCheck = value.subRoutes?.some(route => route.checkEntity === true) ?? false;
  if (needsEntityCheck && !value.entityExists) {
    ctx.addIssue({
      code: 'custom',
      path: ['entityExists'],
      message: 'subRoutes with checkEntity: true requires an entityExists handler',
    });
  }
  if (needsEntityCheck && value.scope !== 'project') {
    ctx.addIssue({
      code: 'custom',
      path: ['subRoutes'],
      message: 'checkEntity: true is only supported on project-scoped screens',
    });
  }
});

const { id: componentId, place: componentPlace, title: componentTitle, exportName: componentExportName } = cockpitComponentSchema.shape;
const componentDefinitionSchema = z.strictObject({
  id: componentId,
  place: componentPlace,
  title: componentTitle,
  exportName: componentExportName.default('default'),
  entryPath: regularFileSchema,
  stylePath: regularFileSchema.regex(/\.css$/).optional(),
});

export type CockpitScreenDefinition = z.input<typeof screenDefinitionSchema>;
export type CockpitComponentDefinition = z.input<typeof componentDefinitionSchema>;

export type RegisteredScreen = Readonly<Omit<z.output<typeof screenDefinitionSchema>, 'subRoutes' | 'workspaceEvents'> & {
  subRoutes?: readonly Readonly<CockpitScreenSubRoute>[] | undefined;
  workspaceEvents?: readonly string[] | undefined;
  pluginName?: string | undefined;
}>;
type RegisteredComponent = Readonly<z.output<typeof componentDefinitionSchema>>;

export const cockpitScreensRegistry = createKeyedRegistry<string, RegisteredScreen>({
  name: 'Cockpit screens',
  bootHint: COCKPIT_PLACES_BOOT_HINT,
});

export const cockpitComponentsRegistry = createKeyedRegistry<string, RegisteredComponent>({
  name: 'Cockpit components',
  bootHint: COCKPIT_PLACES_BOOT_HINT,
});

const claimedScreenRoutes = new Set<string>();

function overlapsRoute(route: string, other: string): boolean {
  return route === other || route.startsWith(`${other}/`) || other.startsWith(`${route}/`);
}

function assertEntryExtension(seam: string, id: string, entryPath: string, bundledFeature: string | undefined, sourceCheckout: boolean): void {
  const source = Boolean(bundledFeature && sourceCheckout && /\.tsx?$/.test(entryPath));
  if (!source && !/\.m?js$/.test(entryPath)) {
    throw new Error(`${seam}: '${id}' requires a .js or .mjs entry.`);
  }
}

function freezeScreen(parsed: z.output<typeof screenDefinitionSchema>, pluginName?: string): RegisteredScreen {
  return Object.freeze({
    ...parsed,
    ...(parsed.subRoutes ? { subRoutes: Object.freeze(parsed.subRoutes.map(sub => Object.freeze({ ...sub }))) } : {}),
    ...(parsed.workspaceEvents ? { workspaceEvents: Object.freeze([...parsed.workspaceEvents]) } : {}),
    ...(pluginName !== undefined ? { pluginName } : {}),
  });
}

export function prepareHostedAssets(
  screenDefs: readonly CockpitScreenDefinition[],
  componentDefs: readonly CockpitComponentDefinition[],
  bundledFeature?: string,
  sourceCheckout = import.meta.url.endsWith('.ts'),
  pluginName?: string,
) {
  const pendingScreens = new Map<string, RegisteredScreen>();
  const pendingRoutes = new Set(detachedChecksActive() ? [] : claimedScreenRoutes);
  for (const raw of screenDefs) {
    const screen = freezeScreen(screenDefinitionSchema.parse(raw), pluginName);
    const { id, scope, route, entryPath } = screen;
    cockpitScreensRegistry.check(id, screen);
    if (pendingScreens.has(id)) throw new Error(`Cockpit screens: duplicate id '${id}'.`);
    assertEntryExtension('Cockpit screens', id, entryPath, bundledFeature, sourceCheckout);
    const key = `${scope}:${route}`;
    if ((scope === 'workspace' && overlapsRoute(route, '/p')) || [...pendingRoutes].some(other => overlapsRoute(key, other))) {
      throw new Error(`Cockpit screens: conflicting route '${key}'.`);
    }
    pendingRoutes.add(key);
    pendingScreens.set(id, screen);
  }

  const pendingComponents = new Map<string, RegisteredComponent>();
  for (const raw of componentDefs) {
    const item = Object.freeze(componentDefinitionSchema.parse(raw));
    assertEntryExtension('Cockpit components', item.id, item.entryPath, bundledFeature, sourceCheckout);
    cockpitComponentsRegistry.check(item.id, item);
    if (pendingComponents.has(item.id)) throw new Error(`Cockpit components: duplicate id '${item.id}'.`);
    pendingComponents.set(item.id, item);
  }

  return {
    screens: [...pendingScreens.values()],
    components: [...pendingComponents.values()],
    // References must resolve within this setup, never against a previous plugin's entries.
    ownsComponent: (key: string, expected: CockpitComponent['place']) => pendingComponents.get(key)?.place === expected,
    commit() {
      for (const [id, screen] of pendingScreens) {
        cockpitScreensRegistry.register(id, screen);
        claimedScreenRoutes.add(`${screen.scope}:${screen.route}`);
      }
      for (const [key, item] of pendingComponents) {
        cockpitComponentsRegistry.register(key, item);
      }
    },
  };
}

export function lookupHostedAsset(kind: 'screen' | 'component', id: string): CockpitHostedAsset | undefined {
  if (kind === 'screen') return cockpitScreensRegistry.isSealed() ? cockpitScreensRegistry.get(id) : undefined;
  return cockpitComponentsRegistry.isSealed() ? cockpitComponentsRegistry.get(id) : undefined;
}

/** Before boot there is no committed snapshot. A booted host always publishes even an empty list. */
export function hostedAssetsHealth(): {
  cockpitScreens?: CockpitScreen[];
  cockpitComponents?: CockpitComponent[];
} {
  const result: { cockpitScreens?: CockpitScreen[]; cockpitComponents?: CockpitComponent[] } = {};
  if (cockpitScreensRegistry.isSealed()) {
    result.cockpitScreens = cockpitScreensRegistry.values().map(({ id, scope, title, route, entryPath, stylePath, subRoutes, workspaceEvents }) => {
      const base = `/api/v1/cockpit/screens/${id}`;
      return {
        id,
        scope,
        title,
        route,
        entryUrl: `${base}/entry.mjs`,
        ...(stylePath || /\.tsx?$/.test(entryPath) ? { styleUrl: `${base}/style.css` } : {}),
        ...(subRoutes?.length ? { subRoutes: subRoutes.map(sub => ({ ...sub })) } : {}),
        ...(workspaceEvents?.length ? { workspaceEvents: [...workspaceEvents] } : {}),
      };
    });
  }
  if (cockpitComponentsRegistry.isSealed()) {
    result.cockpitComponents = cockpitComponentsRegistry.values().map((item) => {
      const base = `/api/v1/cockpit/components/${item.id}`;
      return {
        id: item.id,
        title: item.title,
        place: item.place,
        exportName: item.exportName,
        entryUrl: `${base}/entry.mjs`,
        ...(item.stylePath || /\.tsx?$/.test(item.entryPath) ? { styleUrl: `${base}/style.css` } : {}),
      };
    });
  }
  return result;
}

/** Check whether a screen sub-route's entity exists in `project`; errors, timeouts, and unknown queries return `null`. */
export async function checkScreenEntity(
  project: ServerProjectHandle,
  query: { readonly screenId: string; readonly path: string; readonly [param: string]: string | undefined },
  env: NodeJS.ProcessEnv,
  timeoutMs = COCKPIT_SCREEN_ENTITY_TIMEOUT_MS,
): Promise<boolean | null> {
  if (!cockpitScreensRegistry.isSealed()) return null;
  const { screenId, path, ...rawQuery } = query;
  const screen = cockpitScreensRegistry.get(screenId);
  if (!screen || screen.scope !== 'project' || !screen.entityExists) return null;
  const subRoute = screen.subRoutes?.find(entry => entry.path === path && entry.checkEntity === true);
  if (!subRoute) return null;
  const params: Record<string, string> = {};
  for (const segment of subRoute.path.split('/')) {
    if (!segment.startsWith(':')) continue;
    const name = segment.slice(1);
    const value = rawQuery[name];
    if (typeof value !== 'string' || value.length === 0) return null;
    params[name] = value;
  }
  const frozenParams = Object.freeze(params);
  return runPluginSeamAsync<boolean | null>(
    'Cockpit screen entity',
    screen.id,
    async () => {
      const result = await withPluginTimeout(
        Promise.resolve().then(() => screen.entityExists!(project, frozenParams, env)),
        timeoutMs,
      );
      if (typeof result === 'boolean' || result === null) return result;
      warnPluginOnce('Cockpit screen entity', screen.id, screen.pluginName, 'must return a boolean or null');
      return null;
    },
    null,
    screen.pluginName ?? screen.id,
  );
}
