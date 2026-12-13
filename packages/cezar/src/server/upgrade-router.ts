import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { ServerUpgradeRoute } from '../core/server-hook-registry.ts';

/**
 * The HTTP server's one `upgrade` listener (#781, spec 2026-10-02-live-preview-v1 "WebSocket").
 * Each WebSocket endpoint is a route; the one whose `paths` match handles the upgrade, and an
 * unmatched path is destroyed. Collection refuses routes whose patterns overlap
 * (`upgradeRouteCollision`), so at most one route matches a path. Upgrade-only endpoints never reach Hono, so each one is
 * covered by their own endpoint tests.
 */

/** A plugin's route has the same shape (`core/server-hook-registry.ts`). */
export type UpgradeRoute = ServerUpgradeRoute;

/** The server surface the router needs: the `http.Server` that `serve()` returns has it. */
export interface UpgradeCapableServer {
  on(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
}

export function attachUpgradeRouter(server: UpgradeCapableServer, routes: readonly UpgradeRoute[]): void {
  const collision = upgradeRouteCollision(routes);
  if (collision) throw new Error(collision);
  const compiled = routes.map(route => ({ route, match: matchPath(route.paths) }));
  server.on('upgrade', (req, socket, head) => {
    let pathname: string;
    try {
      // `req.url` on an upgrade is the path (+query); the base only satisfies URL parsing.
      pathname = new URL(req.url ?? '', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    for (const { route, match } of compiled) {
      const params = match(pathname);
      if (params) return route.handle(req, socket, head, params);
    }
    // With an `upgrade` listener installed, Node no longer destroys unhandled upgrades.
    socket.destroy();
  });
}

/** Whether one path can match both patterns: same segment count, and each segment pair is a
 *  param on either side or the same literal. */
export function upgradePathsOverlap(a: string, b: string): boolean {
  const left = a.split('/'), right = b.split('/');
  return left.length === right.length
    && left.every((segment, i) => segment.startsWith(':') || right[i]!.startsWith(':') || segment === right[i]);
}

/** The first pair of overlapping patterns among `routes`, as a refusal message; undefined when none. */
export function upgradeRouteCollision(routes: readonly Pick<UpgradeRoute, 'paths'>[], reserved: readonly string[] = []): string | undefined {
  const seen: string[] = [...reserved];
  for (const route of routes) {
    for (const path of route.paths) {
      const taken = seen.find(other => upgradePathsOverlap(other, path));
      if (taken !== undefined) return `Upgrade route ${path} overlaps ${taken}.`;
    }
    seen.push(...route.paths);
  }
  return undefined;
}

/**
 * A `match` for one or more `/a/:param/b` patterns. A param is one non-empty segment, decoded;
 * one that does not decode is no match.
 */
export function matchPath(patterns: readonly string[]): (pathname: string) => Record<string, string> | undefined {
  const compiled = patterns.map(pattern => pattern.split('/'));
  return pathname => {
    const parts = pathname.split('/');
    for (const segments of compiled) {
      if (segments.length !== parts.length) continue;
      const params: Record<string, string> = {};
      const matched = segments.every((segment, i) => {
        const part = parts[i]!;
        if (!segment.startsWith(':')) return segment === part;
        if (!part) return false;
        try {
          params[segment.slice(1)] = decodeURIComponent(part);
          return true;
        } catch {
          return false;
        }
      });
      if (matched) return params;
    }
    return undefined;
  };
}
