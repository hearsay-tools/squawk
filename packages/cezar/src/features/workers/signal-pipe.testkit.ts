import { execFileSync } from 'node:child_process';
import { closeSync, constants, mkdtempSync, openSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';

/**
 * A named pipe for a shell command the product runs (a teardown command, a Git shim), in a
 * directory of its own outside every checkout. `written` resolves once the command has written to
 * it and closed it: the command's own write is the signal, not a poll for a marker file. The writer
 * blocks until this reader is open, which it is from the call on.
 */
export function signalPipe(): { path: string; written: Promise<string> } {
  const dir = mkdtempSync(join(tmpdir(), 'cez-signal-'));
  const path = join(dir, 'signal');
  execFileSync('mkfifo', [path]);
  const written = readFile(path, 'utf8');
  onTestFinished(() => {
    // A reader still waiting for a writer holds a libuv thread: a write end opened here releases it.
    try { closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK)); } catch { /* no reader left */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return { path, written };
}
