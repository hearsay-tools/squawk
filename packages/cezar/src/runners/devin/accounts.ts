import { join } from 'node:path';
import type { RunnerAccountsData } from '@hearsay-tools/squawk/plugin';

/** Devin stores config under XDG_CONFIG_HOME/devin and credentials under XDG_DATA_HOME/devin,
 *  so no single folder env var moves its login; it carries no named accounts (like omp/opencode). */
export const DEVIN_ACCOUNTS = {
  layout: { envVar: null, defaultBindsHome: false, stateFile: 'in-home' },
  dirMarkers: ['config.json', 'skills'],
  homeSlot: 'devin',
} as const satisfies RunnerAccountsData;

export function devinHome(env: NodeJS.ProcessEnv, userHome: string): string {
  return join(env.XDG_CONFIG_HOME || join(userHome, '.config'), 'devin');
}
