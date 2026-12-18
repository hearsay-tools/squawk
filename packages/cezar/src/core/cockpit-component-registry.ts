import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { cockpitComponentSchema, type CockpitComponent } from '@open-mercato/cezar-contract/cockpit-items';
import { createKeyedRegistry } from './registry.ts';

const file = z.string().refine(path => isAbsolute(path) && statSync(path, { throwIfNoEntry: false })?.isFile(), 'expected an absolute regular file');
const { id, place, title, exportName } = cockpitComponentSchema.shape;
const definition = z.strictObject({
  id, place, title, exportName: exportName.default('default'),
  entryPath: file, stylePath: file.regex(/\.css$/).optional(),
});
export type CockpitComponentDefinition = z.input<typeof definition>;
type Entry = Readonly<z.output<typeof definition>>;
const components = createKeyedRegistry<string, Entry>({ name: 'Cockpit components', bootHint: 'Call sealCockpitComponents() at boot.' });

export function prepareCockpitComponents(
  definitions: CockpitComponentDefinition[], bundledFeature?: string, sourceCheckout = import.meta.url.endsWith('.ts'),
) {
  const pending = new Map<string, Entry>();
  for (const raw of definitions) {
    const item = Object.freeze(definition.parse(raw));
    const source = bundledFeature && sourceCheckout && /\.tsx?$/.test(item.entryPath);
    if (!source && !/\.m?js$/.test(item.entryPath)) throw new Error(`Cockpit components: '${item.id}' requires a .js or .mjs entry.`);
    components.check(item.id, item);
    if (pending.has(item.id)) throw new Error(`Cockpit components: duplicate id '${item.id}'.`);
    pending.set(item.id, item);
  }
  return {
    // References must resolve within this setup, never against a previous plugin's entries.
    owns: (key: string, expected: CockpitComponent['place']) => pending.get(key)?.place === expected,
    commit() { for (const [key, item] of pending) components.register(key, item); },
  };
}

export function sealCockpitComponents(): void { components.seal(); }
export function cockpitComponentsSealed(): boolean { return components.isSealed(); }
export function cockpitComponent(key: string) { return components.isSealed() ? components.get(key) : undefined; }

export function componentHealth(): { cockpitComponents?: CockpitComponent[] } {
  if (!components.isSealed()) return {};
  return { cockpitComponents: components.values().map(item => {
    const base = `/api/v1/cockpit/components/${item.id}`;
    return {
      id: item.id, title: item.title, place: item.place, exportName: item.exportName,
      entryUrl: `${base}/entry.mjs`,
      ...(item.stylePath || /\.tsx?$/.test(item.entryPath) ? { styleUrl: `${base}/style.css` } : {}),
    };
  }) };
}
