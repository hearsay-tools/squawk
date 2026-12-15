import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CockpitModuleDefinition } from '@hearsay-tools/squawk/plugin';

const builtEntry = fileURLToPath(new URL('./screen.mjs', import.meta.url));
const sourceEntry = fileURLToPath(new URL('./screen-src/reports-screen.tsx', import.meta.url));

/**
 * Registers the Reports browser screen module (spike hearsay-tools/squawk#5394).
 * Built packages and host plugins ship prebuilt `./screen.mjs` (zero custom CSS); source
 * checkouts (`tsx`) fall back to `./screen-src/reports-screen.tsx` compiled on demand.
 */
export const reportsCockpitModule: CockpitModuleDefinition = {
  id: 'reports',
  route: '/reports',
  entryPath: existsSync(builtEntry) ? builtEntry : sourceEntry,
  title: 'Reports',
};
