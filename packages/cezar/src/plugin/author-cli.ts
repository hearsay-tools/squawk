import { parseArgs } from 'node:util';

/** The usage text of the author commands, which `hsq plugins --help` prints. */
export const PLUGIN_AUTHOR_USAGE = {
  synopsis: `       hsq plugins build [<folder>]`,
  text: `For plugin authors. These run in the folder of a plugin, also inside a Squawk task, and load no
plugin:

build    writes dist/ of the plugin in <folder> (default: this folder): its server files with the
         TypeScript of the plugin, and src/screen/ with its esbuild and tailwindcss and the theme
         of this Squawk.`,
} as const;

/** The author verbs. They run cold and read no Squawk home, so they also work inside a task (ADR 0090). */
export const PLUGIN_AUTHOR_COMMANDS = ['build'] as const;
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
const COMMANDS: Record<PluginAuthorCommand, (args: string[]) => Run> = {
  build(args) {
    const folder = folderArgument(parseArgs({ args, allowPositionals: true, strict: true, options: {} }).positionals);
    return async out => {
      const screens = await (await import('./build.ts')).buildPlugin(folder);
      out.log(`Built dist/: the server files${screens.map(name => `, ${name}`).join('')}.`);
      return 0;
    };
  },
};

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** `hsq plugins <author verb>`: 0 when done, 1 for wrong arguments, a missing tool or a failed step. */
export async function runPluginAuthorCommand(argv: string[], out: Console, usage: string): Promise<number> {
  let run: Run;
  try {
    run = COMMANDS[argv[0] as PluginAuthorCommand](argv.slice(1));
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
