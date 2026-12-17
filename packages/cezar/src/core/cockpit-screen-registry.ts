import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { cockpitScreenSchema, type CockpitScreen, type CockpitScreenSubRoute } from '@open-mercato/cezar-contract/cockpit-items';
import { createKeyedRegistry, runPluginSeamAsync } from './registry.ts';
import type { ServerProjectHandle } from './server-hook-registry.ts';

export const COCKPIT_SCREEN_ENTITY_TIMEOUT_MS = 5_000;

export type CockpitScreenEntityExists = (
  project: ServerProjectHandle,
  params: Readonly<Record<string, string>>,
  env: NodeJS.ProcessEnv,
) => boolean | null | Promise<boolean | null>;

const file = z.string().refine(path => isAbsolute(path) && statSync(path, { throwIfNoEntry: false })?.isFile(), 'expected an absolute regular file');
const definition = cockpitScreenSchema.omit({ entryUrl: true, styleUrl: true }).extend({
  scope: cockpitScreenSchema.shape.scope.default('project'),
  entryPath: file,
  stylePath: file.regex(/\.css$/).optional(),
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
export type CockpitScreenDefinition = z.input<typeof definition>;
export type RegisteredScreen = Readonly<Omit<z.output<typeof definition>, 'subRoutes' | 'workspaceEvents'> & {
  subRoutes?: readonly Readonly<CockpitScreenSubRoute>[] | undefined;
  workspaceEvents?: readonly string[] | undefined;
}>;
const screens = createKeyedRegistry<string, RegisteredScreen>({ name: 'Cockpit screens', bootHint: 'Call sealCockpitScreens() at boot.' });
const routes = new Set<string>();

function overlaps(route: string, other: string): boolean {
  return route === other || route.startsWith(`${other}/`) || other.startsWith(`${route}/`);
}

function freezeScreen(parsed: z.output<typeof definition>): RegisteredScreen {
  return Object.freeze({
    ...parsed,
    ...(parsed.subRoutes ? { subRoutes: Object.freeze(parsed.subRoutes.map(sub => Object.freeze({ ...sub }))) } : {}),
    ...(parsed.workspaceEvents ? { workspaceEvents: Object.freeze([...parsed.workspaceEvents]) } : {}),
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

export function prepareCockpitScreens(
  definitions: CockpitScreenDefinition[],
  bundledFeature?: string,
  options: { sourceCheckout?: boolean } = {},
) {
  const pending = new Map<string, RegisteredScreen>();
  const claimed = new Set(routes);
  const sourceCheckout = options.sourceCheckout ?? import.meta.url.endsWith('.ts');
  for (const raw of definitions) {
    const screen = freezeScreen(definition.parse(raw));
    const { id, scope, route, entryPath } = screen;
    screens.check(id, screen);
    if (pending.has(id)) throw new Error(`Cockpit screens: duplicate id '${id}'.`);
    const source = bundledFeature && sourceCheckout && /\.tsx?$/.test(entryPath);
    if (!source && !/\.m?js$/.test(entryPath)) throw new Error(`Cockpit screens: '${id}' requires a .js or .mjs entry.`);
    const key = `${scope}:${route}`;
    if ((scope === 'workspace' && overlaps(route, '/p')) || [...claimed].some(other => overlaps(key, other))) {
      throw new Error(`Cockpit screens: conflicting route '${key}'.`);
    }
    claimed.add(key);
    pending.set(id, screen);
  }
  return {
    entries: [...pending.values()],
    commit() {
      for (const [id, screen] of pending) {
        screens.register(id, screen);
        routes.add(`${screen.scope}:${screen.route}`);
      }
    },
  };
}

export function sealCockpitScreens(): void { screens.seal(); }
export function cockpitScreen(id: string): RegisteredScreen | undefined {
  return screens.isSealed() ? screens.get(id) : undefined;
}

export function cockpitScreens(): CockpitScreen[] {
  if (!screens.isSealed()) return [];
  return screens.values().map(({ id, scope, title, route, entryPath, stylePath, subRoutes, workspaceEvents }) => {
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

/** Check whether a screen sub-route's entity exists in `project`; errors, timeouts, and unknown queries return `null`. */
export async function checkCockpitScreenEntity(
  screenId: string,
  path: string,
  rawQuery: Readonly<Record<string, string | undefined>>,
  project: ServerProjectHandle,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = COCKPIT_SCREEN_ENTITY_TIMEOUT_MS,
): Promise<boolean | null> {
  if (!screens.isSealed()) return null;
  const screen = screens.get(screenId);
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
      const result = await withTimeout(
        Promise.resolve().then(() => screen.entityExists!(project, frozenParams, env)),
        timeoutMs,
      );
      if (typeof result === 'boolean' || result === null) return result;
      console.warn(`Cockpit screen entity '${screen.id}' returned a non-boolean result`);
      return null;
    },
    null,
  );
}

/** Before boot there is no committed snapshot. A booted host always publishes even an empty list. */
export function screenHealth() {
  return screens.isSealed() ? { cockpitScreens: cockpitScreens() } : {};
}
