import type { RunnerEnv } from '@hearsay-tools/squawk/plugin';

export const DEVIN_ENV = {
  allowPrefixes: ['DEVIN_', 'COGNITION_'],
} as const satisfies RunnerEnv;
