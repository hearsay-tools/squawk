import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { trackChildExit } from './agent-runner-values.ts';

/** Send SIGTERM once, then SIGKILL after the grace period unless the process exits.
 * Track real exit: ChildProcess.killed only records signal delivery. */
export function modelProbeTeardown(child: ChildProcessWithoutNullStreams, graceMs: number): () => void {
  const hasExited = trackChildExit(child);
  let signalled = false;
  return () => {
    if (signalled || hasExited()) return;
    signalled = true;
    child.kill('SIGTERM');
    const escalation = setTimeout(() => {
      if (hasExited()) return;
      child.kill('SIGKILL');
    }, graceMs);
    escalation.unref?.();
  };
}

/** Collect a probe's stdout up to `maxChars`, then report the overflow once and keep no more. Drains stderr. */
export function collectProbeStdout(child: ChildProcessWithoutNullStreams, maxChars: number, onOverflow: () => void): () => string {
  let stdout = '';
  let overflowed = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (overflowed) return;
    stdout += chunk;
    if (stdout.length <= maxChars) return;
    overflowed = true;
    onOverflow();
  });
  child.stderr.resume();
  return () => stdout;
}
