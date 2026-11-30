import { Hono } from 'hono';
import type { Home } from '../home/home.ts';
import { readInstallMarker } from '../home/install-marker.ts';

export interface WorkspaceIdentityRouteDeps {
  home: Home;
  version: string;
}

/**
 * `GET /api/v1/workspace/identity` — returns `{ installId, version }` from the home's install
 * marker (`home/install-marker.ts`) on every server (hearsay-tools/squawk#4537).
 */
export function createWorkspaceIdentityRoutes({ home, version }: WorkspaceIdentityRouteDeps) {
  return new Hono().get('/workspace/identity', (c) => {
    try {
      const marker = readInstallMarker(home.root);
      if (!marker) {
        return c.json({ error: 'Workspace install identity is unavailable.' }, 503);
      }
      return c.json({ installId: marker.installId, version }, 200);
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : 'Workspace install identity is unreadable.' },
        503,
      );
    }
  });
}
