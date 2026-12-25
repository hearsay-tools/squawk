import { fileURLToPath } from 'node:url';
import { shellQuote } from '../core/shell-env.ts';

/** The running Squawk as a program and its arguments: the Node that runs it and the absolute path of its entry. */
export function squawkInvocation(): [command: string, ...args: string[]] {
  const source = import.meta.url.endsWith('.ts');
  const entry = fileURLToPath(new URL(source ? '../index.ts' : '../index.js', import.meta.url));
  return [process.execPath, ...(source ? ['--import', import.meta.resolve('tsx')] : []), entry];
}

/**
 * The POSIX shell command that starts the running Squawk, each part of `squawkInvocation()` quoted.
 * Put it in text for an agent, which may have no `hsq` on its PATH, and
 * add the subcommand after a space: `${squawkCommand()} automation list`.
 */
export function squawkCommand(): string {
  return squawkInvocation().map(shellQuote).join(' ');
}
