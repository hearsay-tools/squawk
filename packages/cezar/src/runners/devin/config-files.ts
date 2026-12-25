import type { RunnerConfigFiles } from '@hearsay-tools/squawk/plugin';

export const DEVIN_CONFIG_FILES: RunnerConfigFiles = {
  files: [],
  agentConfig: {
    label: 'Devin',
    note: 'Uses your existing Devin CLI setup.',
    groups: [
      { id: 'settings', label: 'Settings', empty: 'Uses your existing Devin CLI setup.' },
      { id: 'mcp', label: 'MCP', note: 'Squawk supplies its tools through ACP.', empty: 'No MCP configuration files are exposed.' },
      { id: 'memory', label: 'Memory & instructions', empty: 'Squawk sends task instructions through ACP.' },
    ],
  },
};
