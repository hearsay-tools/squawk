import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { squawkCommand } from './squawk-command.ts';

afterEach(() => { vi.unstubAllGlobals(); });

/** What a POSIX shell passes to a program for `command`: one line per word. */
const words = (command: string) => execFileSync('/bin/sh', ['-c', `printf '%s\\n' ${command}`], { encoding: 'utf8' }).trimEnd().split('\n');

/** Windows has no `/bin/sh` to split the words. */
it.skipIf(process.platform === 'win32')('starts the running Squawk by its absolute entry, also when the shell has no hsq', () => {
  const [node, ...args] = words(squawkCommand());
  expect(node).toBe(process.execPath);
  expect(args.at(-1)).toBe(fileURLToPath(new URL('../index.ts', import.meta.url)));
  // Node cannot run the TypeScript entry of a checkout alone.
  expect(args.slice(0, -1)).toEqual(['--import', import.meta.resolve('tsx')]);
});

it.skipIf(process.platform === 'win32')('keeps a path with a space, a quote and shell syntax as one word', () => {
  const execPath = "/opt/my node's/$(touch x)/node";
  vi.stubGlobal('process', Object.create(process, { execPath: { value: execPath } }));
  const command = squawkCommand();
  vi.unstubAllGlobals();
  expect(words(command)[0]).toBe(execPath);
});
