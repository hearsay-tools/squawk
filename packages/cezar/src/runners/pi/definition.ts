import { join } from 'node:path';
import { defineRunner, productEnv } from '@hearsay-tools/squawk/plugin';
import { PI_FACTS } from './facts.ts';
import { PI_MODELS } from './models.ts';
import { PI_AGENT_CONFIG, PI_CONFIG_FILES } from './config-files.ts';
import { PI_EXTRA_TOOLS } from './extra-tools.ts';
import { PI_SPEC_SUPPORT } from './spec-support.ts';
import { PI_DETECTION } from './detection.ts';
import { PI_CLI } from './cli.ts';
import { PI_LOGIN } from './login.ts';
import { PI_ACCOUNTS } from './accounts.ts';
import { PI_ENV } from './env.ts';
import { PI_MOCK } from './mock.ts';
import { PI_DISPLAY } from './display.ts';

const piAgentDir = (env: NodeJS.ProcessEnv, home: string): string => env.PI_CODING_AGENT_DIR?.trim() || join(home, '.pi', 'agent');

/** The Pi runner. */
export const piRunner = defineRunner({
  id: 'pi',
  facts: PI_FACTS,
  specSupport: PI_SPEC_SUPPORT,
  detection: PI_DETECTION,
  cli: PI_CLI,
  loadAdapter: async () => new (await import('./pi-runner.ts')).PiRunner(),
  models: {
    ...PI_MODELS,
    loadSettings: async () => (await import('./model-settings.ts')).piModelSettingsStrategy,
  },
  loadModelCatalog: async () => (await import('./pi-model-catalog.ts')).discoverPiModels,
  loadSkillCatalog: async () => (await import('./pi-skill-catalog.ts')).discoverPiSkills,
  configFiles: { files: PI_CONFIG_FILES, agentConfig: PI_AGENT_CONFIG },
  extraTools: PI_EXTRA_TOOLS,
  login: { ...PI_LOGIN, executable: () => productEnv('PI_BIN') ?? 'pi' },
  accounts: {
    ...PI_ACCOUNTS,
    // `$PI_CODING_AGENT_DIR` relocates Pi's agent dir; a blank value is ignored.
    homeDir: piAgentDir,
    sandboxPaths: (env, home) => ({ readOnly: [join(home, '.agents', 'skills')], readWrite: [piAgentDir(env, home)] }),
  },
  env: PI_ENV,
  mock: PI_MOCK,
  loadLogin: async () => ({ parse: (await import('./login-probe.ts')).parsePiStatus }),
  display: PI_DISPLAY,
});
