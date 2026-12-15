/**
 * Spike prototype B (hearsay-tools/squawk#5381): Registers the prebuilt browser screen module
 * shipped inside the reports plugin folder (`./screen.mjs`).
 */
import { fileURLToPath } from 'node:url';
import type { CockpitModuleDefinition } from '@hearsay-tools/squawk/plugin';

export const reportsCockpitModule: CockpitModuleDefinition = {
  id: 'reports',
  route: '/reports',
  entryPath: fileURLToPath(new URL('./screen.mjs', import.meta.url)),
  title: 'Reports',
};
