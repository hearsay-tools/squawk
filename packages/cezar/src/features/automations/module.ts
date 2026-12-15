import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CockpitModuleDefinition } from '@hearsay-tools/squawk/plugin';

const builtEntry = fileURLToPath(new URL('./screen.mjs', import.meta.url));
const sourceEntry = fileURLToPath(new URL('./screen-src/automations-route.tsx', import.meta.url));
const builtStyle = fileURLToPath(new URL('./style.css', import.meta.url));
const sourceStyle = fileURLToPath(new URL('./screen-src/automations.css', import.meta.url));

/**
 * Registers the Automations browser screen module (spike hearsay-tools/squawk#5394).
 * Built packages and host plugins ship prebuilt `./screen.mjs` + `./style.css`; source checkouts
 * (`tsx`) fall back to `./screen-src/automations-route.tsx` compiled on demand.
 */
export const automationsCockpitModule: CockpitModuleDefinition = {
  id: 'automations',
  route: '/automations',
  entryPath: existsSync(builtEntry) ? builtEntry : sourceEntry,
  stylePath: existsSync(builtStyle) ? builtStyle : sourceStyle,
  title: 'Automations',
};
