/**
 * One run of a plugin command for the server test kit: its environment, and the output it writes.
 * The command runs in this process, so the capture follows the command's own async work. Output of
 * the test, its reporter, the cockpit app and a second command goes where it went before.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { Console } from 'node:console';
import { Writable } from 'node:stream';
import type { CliCommandDefinition } from '../core/cli-registry.ts';
import { productEnvEntries } from '../core/product-env.ts';
import type { Home } from '../home/home.ts';

/** What one command run returned and wrote. */
export interface PluginTestCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** The address and credentials of the session a test runs in. A command under test never gets them. */
const SESSION_ENV = [
  'COCKPIT_URL', 'PROJECT_ID', 'TASK_ID', 'TASK_DIR', 'PROJECT_ROOT', 'URL', 'ARTIFACTS_DIR',
  'DELEGATION_URL', 'DELEGATION_TOKEN', 'TOOL_SOCKET', 'TOOL_TOKEN', 'TOOL_CLIENT', 'MCP_TOKEN', 'PREVIEW_CDP_URL',
].flatMap(name => Object.keys(productEnvEntries(name, '')));

/** `process.env` without that session, then `entries`, then the test's `own` values; an undefined value removes the key. */
export function commandEnv(entries: Readonly<Record<string, string>>, own: Readonly<Record<string, string | undefined>> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of SESSION_ENV) delete env[key];
  Object.assign(env, entries);
  for (const [key, value] of Object.entries(own)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

type StreamName = 'stdout' | 'stderr';

class Capture {
  readonly #chunks: Record<StreamName, Buffer[]> = { stdout: [], stderr: [] };
  readonly console = new Console({ stdout: this.#sink('stdout'), stderr: this.#sink('stderr') });
  /** False after the run: late output of the command goes to the process. */
  open = true;

  write(stream: StreamName, chunk: string | Uint8Array, encoding?: BufferEncoding): void {
    this.#chunks[stream].push(typeof chunk === 'string' ? Buffer.from(chunk, encoding) : Buffer.from(chunk));
  }

  text(stream: StreamName): string {
    return Buffer.concat(this.#chunks[stream]).toString('utf8');
  }

  #sink(stream: StreamName): Writable {
    return new Writable({ write: (chunk: Buffer, _encoding, done) => { this.write(stream, chunk); done(); } });
  }
}

const captures = new AsyncLocalStorage<Capture>();
const activeCapture = (): Capture | undefined => {
  const capture = captures.getStore();
  return capture?.open ? capture : undefined;
};

/** Replaces `target[key]` and returns the function that puts the original back, unless something replaced it since. */
function patch<T extends object, K extends keyof T>(target: T, key: K, replace: (original: T[K]) => T[K]): () => void {
  const own = Object.getOwnPropertyDescriptor(target, key);
  const replacement = replace(target[key]);
  target[key] = replacement;
  return () => {
    if (target[key] !== replacement) return;
    if (own) Object.defineProperty(target, key, own);
    else delete target[key];
  };
}

function patchStream(name: StreamName): () => void {
  const stream = process[name];
  return patch(stream, 'write', original => function write(...args: Parameters<typeof original>): boolean {
    const capture = activeCapture();
    if (!capture) return Reflect.apply(original, stream, args);
    const [chunk, second, third] = args as [string | Uint8Array, unknown, unknown];
    capture.write(name, chunk, typeof second === 'string' ? second as BufferEncoding : undefined);
    const done = typeof second === 'function' ? second : third;
    if (typeof done === 'function') queueMicrotask(() => { done(); });
    return true;
  } as typeof original);
}

/** A test runner can replace `console`, which then does not write to `process.stdout`. */
function patchConsole(): Array<() => void> {
  const target = globalThis.console as unknown as Record<string, unknown>;
  return Object.keys(target).filter(key => typeof target[key] === 'function' && key !== 'Console').map(key =>
    patch(target, key, original => (...args: unknown[]) => {
      const capture = activeCapture();
      const own = capture && (capture.console as unknown as Record<string, unknown>)[key];
      return typeof own === 'function' ? Reflect.apply(own, capture!.console, args) : Reflect.apply(original as () => unknown, target, args);
    }));
}

let running = 0;
let restore: Array<() => void> = [];

async function captured(run: () => Promise<number>): Promise<PluginTestCommandResult> {
  const capture = new Capture();
  if (running++ === 0) restore = [patchStream('stdout'), patchStream('stderr'), ...patchConsole()];
  try {
    const exitCode = await captures.run(capture, async () => {
      try {
        return await run();
      } catch (error) {
        // As the `hsq` entry reports a command that throws.
        console.error(error instanceof Error ? error.message : String(error));
        return 1;
      }
    });
    return { exitCode, stdout: capture.text('stdout'), stderr: capture.text('stderr') };
  } finally {
    capture.open = false;
    if (--running === 0) for (const undo of restore.splice(0)) undo();
  }
}

type RunnableCommand = Extract<CliCommandDefinition, { parseMode: 'subcommand' }>;

/** The command `hsq <name>` runs, among `commands`. */
export function runnableCommand(commands: readonly CliCommandDefinition[], name: string | undefined): RunnableCommand {
  const command = commands.find(item => item.name === name);
  if (!command) throw new Error(`The plugin registers no CLI command '${name ?? ''}'.`);
  if (command.parseMode !== 'subcommand') throw new Error(`The plugin test host cannot run '${command.name}': it runs only commands with parseMode 'subcommand'.`);
  return command;
}

/** Runs `command` as `hsq <name> <args>` does after dispatch. */
export function runCapturedCommand(command: RunnableCommand, args: readonly string[], home: Home, env: NodeJS.ProcessEnv): Promise<PluginTestCommandResult> {
  return captured(async () => (await command.load(() => home))([...args], env));
}
