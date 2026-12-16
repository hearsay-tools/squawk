import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { cockpitScreenSchema, type CockpitScreen } from '@open-mercato/cezar-contract/cockpit-items';
import { createKeyedRegistry } from './registry.ts';

const file = z.string().refine(path => isAbsolute(path) && statSync(path, { throwIfNoEntry: false })?.isFile(), 'expected an absolute regular file');
const definition = cockpitScreenSchema.omit({ entryUrl: true, styleUrl: true }).extend({
  scope: cockpitScreenSchema.shape.scope.default('project'),
  entryPath: file,
  stylePath: file.regex(/\.css$/).optional(),
});
export type CockpitScreenDefinition = z.input<typeof definition>;
export type RegisteredScreen = Readonly<z.output<typeof definition>>;
const screens = createKeyedRegistry<string, RegisteredScreen>({ name: 'Cockpit screens', bootHint: 'Call sealCockpitScreens() at boot.' });
const routes = new Set<string>();

function overlaps(route: string, other: string): boolean {
  return route === other || route.startsWith(`${other}/`) || other.startsWith(`${route}/`);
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
    const screen = Object.freeze(definition.parse(raw));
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
  return screens.values().map(({ id, scope, title, route, entryPath, stylePath }) => {
    const base = `/api/v1/cockpit/screens/${id}`;
    return { id, scope, title, route, entryUrl: `${base}/entry.mjs`,
      ...(stylePath || /\.tsx?$/.test(entryPath) ? { styleUrl: `${base}/style.css` } : {}) };
  });
}

/** Before boot there is no committed snapshot. A booted host always publishes even an empty list. */
export function screenHealth() {
  return screens.isSealed() ? { cockpitScreens: cockpitScreens() } : {};
}
