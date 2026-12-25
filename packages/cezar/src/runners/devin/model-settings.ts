import type { AgentModelSettingsStrategy } from '@hearsay-tools/squawk/plugin';

export const devinModelSettings: AgentModelSettingsStrategy = {
  runner: 'devin',
  read: async (_cwd, env) => ({ model: env.DEVIN_MODEL }),
};
