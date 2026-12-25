import type { RunnerDisplay } from '@hearsay-tools/squawk/plugin';

export const DEVIN_DISPLAY = {
  displayName: 'Devin',
  modelListName: 'Devin',
  modelIdScope: 'own',
  pickerLabel: 'Devin',
  pickerDescription: 'Devin CLI over ACP',
  icon: 'bot',
  installHint: 'https://cli.devin.ai',
  loginCommand: 'devin auth login',
} as const satisfies RunnerDisplay;
