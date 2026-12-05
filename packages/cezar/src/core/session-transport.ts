import { Hono, type Env, type Schema } from 'hono';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';

/**
 * Private loopback HTTP listener (127.0.0.1:0, ADR 0046) owned by core for both cockpit and
 * headless `hsq run` sessions. Features mount their Hono routers by path prefix without core
 * importing any feature module.
 */
export interface SessionTransport {
  /** Base loopback origin: `http://127.0.0.1:<port>`. */
  readonly origin: string;
  /** Mount a feature's Hono router under `prefix` (for example `/api/v1/delegation`). */
  mount<E extends Env, S extends Schema, BasePath extends string>(
    prefix: string,
    routes: Hono<E, S, BasePath>,
  ): { url: string; unmount(): void };
  /** Full loopback URL for `prefix`: `${origin}${normalizedPrefix}`. */
  urlFor(prefix: string): string;
  /** In-process request dispatch for tests. */
  fetch(request: Request): Response | Promise<Response>;
  close(): Promise<void>;
}

function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim();
  if (!trimmed.startsWith('/')) throw new Error(`Session transport mount prefix must start with '/': ${prefix}`);
  return trimmed.length > 1 && trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
}

/** Validate that a session listener URL uses loopback HTTP (`127.0.0.1:<port>`) with no credentials, query or fragment. */
export function isLoopbackSessionUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && Boolean(url.port) && Number(url.port) >= 1 &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export async function startSessionTransport(): Promise<SessionTransport> {
  // Rebuild a fresh Hono router whenever mounts change so Hono's compiled matcher stays current.
  const mounts = new Map<string, Hono>();
  let app = new Hono();
  const rebuild = () => {
    const next = new Hono();
    // Mount longer prefixes first so `/api/v1/delegation` and `/api/v1/p/:projectId` match before `/api/v1`.
    const ordered = [...mounts.entries()].sort(([a], [b]) => b.length - a.length || a.localeCompare(b));
    for (const [prefix, routes] of ordered) next.route(prefix, routes);
    app = next;
  };
  const dispatch = (request: Request): Response | Promise<Response> => app.fetch(request);
  const server = serve({ fetch: dispatch, hostname: '127.0.0.1', port: 0 });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
  } catch (error) {
    server.close();
    throw error;
  }
  const address = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${address.port}`;
  let closed = false;
  return {
    origin,
    mount(prefix, routes) {
      if (closed) throw new Error('Session transport is closed');
      const key = normalizePrefix(prefix);
      const mounted = routes as unknown as Hono;
      mounts.set(key, mounted);
      rebuild();
      const unmount = () => {
        if (mounts.get(key) !== mounted) return;
        mounts.delete(key);
        rebuild();
      };
      return { url: `${origin}${key}`, unmount };
    },
    urlFor(prefix) {
      return `${origin}${normalizePrefix(prefix)}`;
    },
    fetch: dispatch,
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      mounts.clear();
      rebuild();
      return new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        if ('closeAllConnections' in server) server.closeAllConnections();
      });
    },
  };
}
