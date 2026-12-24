// An execution provider plugin as an operator would drop it into `<config>/plugins/`: plain JS and
// no import from Squawk but `@hearsay-tools/squawk/plugin`. A real provider starts a sandbox here.
// This one starts `box.mjs`, which records the command it was given and then runs it.
import { runnerSandboxPaths } from '@hearsay-tools/squawk/plugin';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const box = fileURLToPath(new URL('./box.mjs', import.meta.url));

export default function setup(api) {
  api.registerExecutionProvider({
    id: 'ext-box',
    label: 'External box',
    async prepare({ runner, env, config }) {
      if (config.fail === 'prepare') throw new Error('ext-box cannot prepare');
      return {
        state: { writable: runnerSandboxPaths(runner, env).readWrite },
        dispose() { appendFileSync(config.log, `${JSON.stringify({ disposed: runner })}\n`); },
      };
    },
    wrap(file, args, { purpose, config, prepared }) {
      if (config.fail === 'wrap') throw new Error('ext-box cannot wrap');
      const record = { purpose, writable: prepared?.state.writable };
      return { file: process.execPath, argv: [box, config.log, config.cgroups, JSON.stringify(record), file, ...args], env: { EXT_BOX: purpose } };
    },
  });
}
