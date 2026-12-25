import type { RunnerLoginData } from '@hearsay-tools/squawk/plugin';

export const DEVIN_LOGIN = {
  statusArgs: ['auth', 'status'],
  loginArgs: ['auth', 'login'],
  installHint: 'Install the Devin CLI (https://cli.devin.ai), then run `devin auth login` or set DEVIN_API_KEY.',
} as const satisfies RunnerLoginData;
