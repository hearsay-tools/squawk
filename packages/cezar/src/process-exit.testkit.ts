import { spawn } from 'node:child_process';
import { once } from 'node:events';

/** Waits in the kernel for one pid to exit: a pidfd on Linux (5.3+, Python 3.9+), kqueue's
 *  NOTE_EXIT on macOS and the BSDs. A pid that is already gone ends the wait at once. */
const WAIT_FOR_EXIT = `
import os, select, sys
pid = int(sys.argv[1])
try:
    if hasattr(os, 'pidfd_open'):
        fd = os.pidfd_open(pid)
        select.select([fd], [], [])
    else:
        kq = select.kqueue()
        kq.control([select.kevent(pid, select.KQ_FILTER_PROC, select.KQ_EV_ADD, select.KQ_NOTE_EXIT)], 1, None)
except ProcessLookupError:
    pass
`;

/**
 * Resolves once `pid` has exited, whoever its parent is: the kernel's exit event, not a poll of the
 * process table. An exited process that waits for its reaper (a zombie) counts as exited. Rejects
 * when the wait cannot run, or when the process is still running after `ms`.
 */
// bound: a hang guard only; the kernel's exit event ends every wait for a process that exits.
export async function processExit(pid: number, ms = 10_000): Promise<void> {
  const waiter = spawn('python3', ['-I', '-c', WAIT_FOR_EXIT, String(pid)], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  waiter.stderr!.on('data', chunk => { stderr += String(chunk); });
  const exited = once(waiter, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
  const guard = setTimeout(() => waiter.kill('SIGKILL'), ms);
  try {
    const [code, signal] = await exited;
    if (signal === 'SIGKILL') throw new Error(`process ${pid} still ran after ${ms} ms`);
    if (code !== 0) throw new Error(`the exit wait for process ${pid} failed: ${stderr.trim()}`);
  } finally {
    clearTimeout(guard);
  }
}
