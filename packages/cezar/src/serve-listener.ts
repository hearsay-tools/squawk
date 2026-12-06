import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';

/**
 * SIGHUP is acted on only when Squawk runs on a terminal. GNU `nohup` moves stdin and stdout
 * off the terminal, so `nohup cez serve` is not on one. Node resets SIGHUP to its default at
 * startup, discarding the ignore disposition `nohup` set, so off a terminal Squawk ignores
 * hangups itself (hearsay-tools/cezarion#915).
 */
export function onTerminal(): boolean {
  return process.platform !== 'win32' && (Boolean(process.stdin.isTTY) || Boolean(process.stdout.isTTY));
}

export function ignoreHangupOffTerminal(): void {
  if (process.platform !== 'win32' && !onTerminal()) process.on('SIGHUP', () => {});
}

/**
 * Linux name of the lock that admits one cockpit contender per host and port. libuv sets
 * SO_REUSEADDR, so two processes can both bind one port; when both then call listen(), the
 * kernel can refuse both (hearsay-tools/squawk#4996). An abstract Unix socket bind is atomic
 * and the kernel releases it when its process exits. The host is hashed: a socket name holds at
 * most 107 bytes, and a valid DNS name alone can be longer.
 */
export function cockpitPortLockName(port: number, bindHost: string): string {
  return `\0squawk-cockpit-port/${createHash('sha256').update(bindHost).digest('hex')}/${port}`;
}

function portInUse(port: number, bindHost: string): Error {
  return new Error(
    `Cockpit port ${port} on ${bindHost} is already in use. ` +
    'Open the existing cockpit if it is serving there, stop the process using this port, ' +
    'or pass --port <free-port> to deliberately start another cockpit.',
  );
}

/** Hold the contender lock while the cockpit holds the port. Port 0 and other systems need none:
 * the OS picks an unbound port, and BSD and Windows refuse a second bind to one address. */
async function lockCockpitPort(port: number, bindHost: string): Promise<NetServer | undefined> {
  if (port === 0 || process.platform !== 'linux') return undefined;
  const lock = createNetServer();
  try {
    lock.listen(cockpitPortLockName(port, bindHost));
    await once(lock, 'listening');
  } catch (error) {
    lock.close();
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') throw portInUse(port, bindHost);
    throw error;
  }
  lock.unref();
  return lock;
}

/** Acquire once, on the actual bind host; --port 0 delegates selection to the OS. */
export async function acquireServeListener(port: number, bindHost = '127.0.0.1'): Promise<Server> {
  const lock = await lockCockpitPort(port, bindHost);
  const listener = createServer((_request, response) => {
    response.writeHead(503, { 'Content-Type': 'text/plain', 'Connection': 'close' });
    response.end('Cockpit is starting; retry shortly.\n');
  });
  try {
    listener.listen(port, bindHost);
    await once(listener, 'listening');
  } catch (error) {
    listener.close();
    lock?.close();
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') throw portInUse(port, bindHost);
    throw error;
  }
  if (lock) listener.once('close', () => lock.close());
  return listener;
}

export async function waitForHealth(healthUrl: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(healthUrl);
      if (res.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

