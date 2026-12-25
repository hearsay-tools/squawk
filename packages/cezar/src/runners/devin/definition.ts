import { defineRunner, productEnv } from '@hearsay-tools/squawk/plugin';
import { DEVIN_FACTS } from './facts.ts';
import { DEVIN_SPEC_SUPPORT } from './spec-support.ts';
import { DEVIN_DETECTION } from './detection.ts';
import { DEVIN_CLI } from './cli.ts';
import { DEVIN_MODELS } from './models.ts';
import { DEVIN_ACCOUNTS, devinHome } from './accounts.ts';
import { DEVIN_ENV } from './env.ts';
import { DEVIN_MOCK } from './mock.ts';
import { DEVIN_DISPLAY } from './display.ts';
import { DEVIN_LOGIN } from './login.ts';
import { DEVIN_EXTRA_TOOLS } from './extra-tools.ts';
import { DEVIN_CONFIG_FILES } from './config-files.ts';

export const devinRunner = defineRunner({
  id: 'devin',
  facts: DEVIN_FACTS,
  specSupport: DEVIN_SPEC_SUPPORT,
  detection: DEVIN_DETECTION,
  cli: DEVIN_CLI,
  models: {
    ...DEVIN_MODELS,
    loadSettings: async () => (await import('./model-settings.ts')).devinModelSettings,
  },
  accounts: {
    ...DEVIN_ACCOUNTS,
    homeDir: devinHome,
  },
  env: DEVIN_ENV,
  mock: DEVIN_MOCK,
  display: DEVIN_DISPLAY,
  login: { ...DEVIN_LOGIN, executable: () => productEnv('DEVIN_BIN') || 'devin' },
  configFiles: DEVIN_CONFIG_FILES,
  extraTools: DEVIN_EXTRA_TOOLS,
  loadLogin: async () => (await import('./login-probe.ts')).devinLogin,
  loadAdapter: async () => new (await import('./devin-runner.ts')).DevinRunner(),
  loadModelCatalog: async () => (await import('./devin-model-catalog.ts')).discoverDevinModels,
  loadModelCatalogKey: async () => (await import('./devin-model-catalog.ts')).devinModelCatalogKey,
  loadSkillCatalog: async () => (await import('./devin-skill-catalog.ts')).discoverDevinSkills,
});
