import { productEnv, type RunnerDetection } from '@hearsay-tools/squawk/plugin';

export const DEVIN_DETECTION = {
  binary: 'devin',
  binOverride: () => productEnv('DEVIN_BIN') || undefined,
  dryRun: 'unless-bin-override',
  banner: { pattern: /^devin \d+\.\d+\.\d+/, label: 'the Devin CLI' },
  availableHint: 'Uses `devin auth login` credentials or DEVIN_API_KEY.',
  missingHint: 'Install the Devin CLI (https://cli.devin.ai) and run `devin auth login`, or put `devin` on PATH.',
} as const satisfies RunnerDetection;
