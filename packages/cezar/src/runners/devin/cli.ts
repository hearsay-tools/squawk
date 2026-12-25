import type { RunnerCli } from '@hearsay-tools/squawk/plugin';

export const DEVIN_CLI = {
  terminalExecutable: { kind: 'path-name', name: 'devin' },
  resumeArgs: id => `--resume ${id}`,
  installSource: null,
  openTarget: { label: 'Devin CLI', icon: 'bot' },
} as const satisfies RunnerCli;
