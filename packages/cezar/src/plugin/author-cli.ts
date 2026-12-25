import { parseArgs } from 'node:util';

/** The usage text of the author commands, which `hsq plugins --help` prints. */
export const PLUGIN_AUTHOR_USAGE = {
  synopsis: `       hsq plugins build [<folder>]
       hsq plugins check [<folder>] [--allow-unstable] [--json]
       hsq plugins compat [<folder>] --squawk <version or .tgz> [--plugin <npm package or .tgz>]`,
  text: `For plugin authors. These run in the folder of a plugin, also inside a Squawk task, and load no
plugin:

build    writes dist/ of the plugin in <folder> (default: this folder): its server files with the
         TypeScript of the plugin, and src/screen/ with its esbuild and tailwindcss and the theme
         of this Squawk.
check    packs that plugin as npm publishes it, and prints each file that breaks a rule of the
         package: what an install refuses or does not have, private and unstable Squawk entries
         (--allow-unstable accepts the unstable ones), server code or a second React in a screen,
         and a React, router or query client that does not fit the one of the cockpit. Exits with
         1 when there is a problem. Run it after build.
compat   runs the scripts build and test:built of that plugin with another Squawk, a version or tag
         on npm such as nightly, or a .tgz file. --plugin tests that package of the plugin instead
         of a new build: HSQ_PLUGIN_DIR names its folder for the tests. It replaces Squawk in
         node_modules; run npm ci to go back.`,
} as const;

/** The author verbs. They run cold and read no Squawk home, so they also work inside a task (ADR 0091). */
export const PLUGIN_AUTHOR_COMMANDS = ['build', 'check', 'compat'] as const;
export type PluginAuthorCommand = typeof PLUGIN_AUTHOR_COMMANDS[number];

/** Whether `hsq plugins <argv>` is an author command. */
export function isPluginAuthorCommand(argv: readonly string[]): boolean {
  return (PLUGIN_AUTHOR_COMMANDS as readonly string[]).includes(argv[0] ?? '');
}

type Run = (out: Console) => Promise<number>;

function folderArgument(positionals: readonly string[]): string {
  if (positionals.length > 1) throw new Error(`unexpected argument: ${positionals[1]}`);
  return positionals[0] ?? process.cwd();
}

/** Each entry reads the arguments first and then returns the work, so a wrong argument prints the usage. */
const COMMANDS: Record<PluginAuthorCommand, (args: string[]) => Run | Promise<Run>> = {
  build(args) {
    const folder = folderArgument(parseArgs({ args, allowPositionals: true, strict: true, options: {} }).positionals);
    return async out => {
      const screens = await (await import('./build.ts')).buildPlugin(folder, undefined, line => { out.error(line); });
      out.log(`Built dist/: the server files${screens.map(name => `, ${name}`).join('')}.`);
      return 0;
    };
  },
  check(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { json: { type: 'boolean' }, 'allow-unstable': { type: 'boolean' } } });
    const folder = folderArgument(positionals);
    return async out => {
      const problems = await (await import('./check.ts')).checkPlugin(folder, { allowUnstable: values['allow-unstable'] === true });
      if (values.json) out.log(JSON.stringify({ problems }, null, 2));
      else if (problems.length === 0) out.log('The package has no problem.');
      for (const { file, line, rule, message: text } of values.json ? [] : problems) out.error(`${file}${line === undefined ? '' : `:${line}`}: ${text} (${rule})`);
      return problems.length === 0 ? 0 : 1;
    };
  },
  async compat(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { squawk: { type: 'string' }, plugin: { type: 'string' } } });
    const folder = folderArgument(positionals);
    const { compatRequest, testPluginCompat } = await import('./compat.ts');
    const request = compatRequest(values.squawk, values.plugin, process.cwd());
    return async out => {
      await testPluginCompat(folder, request, line => out.log(line));
      return 0;
    };
  },
};

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** `hsq plugins <author verb>`: 0 when done, 1 for wrong arguments, a missing tool, a failed step or a package problem. */
export async function runPluginAuthorCommand(argv: string[], out: Console, usage: string): Promise<number> {
  let run: Run;
  try {
    run = await COMMANDS[argv[0] as PluginAuthorCommand](argv.slice(1));
  } catch (error) {
    out.error(`${message(error)}\n\n${usage}`);
    return 1;
  }
  try {
    return await run(out);
  } catch (error) {
    out.error(message(error));
    return 1;
  }
}
