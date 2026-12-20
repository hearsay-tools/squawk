import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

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

/** Whether this host can wait in the kernel: Python 3 with `os.pidfd_open` (Linux 5.3+, Python
 *  3.9+) or `select.kqueue` (macOS, the BSDs), and a kernel that grants a pidfd. */
const kernelExitWait = spawnSync('python3', ['-I', '-c',
  "import os, select\nif hasattr(os, 'pidfd_open'): os.close(os.pidfd_open(os.getpid()))\nelif not hasattr(select, 'kqueue'): raise SystemExit(1)"],
{ stdio: 'ignore' }).status === 0;

/** Still running: signal 0 reaches it, and on Linux it is not a zombie. */
function running(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  if (process.platform !== 'linux') return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 1).trim()[0] !== 'Z';
  } catch { return false; }
}

/** A host with no kernel exit wait: read the process table until the process has exited. */
async function pollExit(pid: number, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  // bound: only on a host without Python's pidfd or kqueue, where the kernel's exit event cannot be read; a hang guard.
  while (running(pid)) {
    if (Date.now() > deadline) throw new Error(`process ${pid} still ran after ${ms} ms`);
    await delay(20);
  }
}

/**
 * Resolves once `pid` has exited, whoever its parent is: the kernel's exit event, not a poll of the
 * process table. An exited process that waits for its reaper (a zombie) counts as exited. A host
 * without the kernel wait reads the process table instead. Rejects when the process still runs after `ms`.
 */
// bound: a hang guard only; the kernel's exit event ends every wait for a process that exits.
export async function processExit(pid: number, ms = 10_000): Promise<void> {
  if (!kernelExitWait) return pollExit(pid, ms);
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
