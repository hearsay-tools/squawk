import type { ServerHookDefinition } from '@hearsay-tools/squawk/plugin';
import { reportsIndex } from './reports-index.ts';

/**
 * Starts the reports index at the two moments of today:
 *   - boot project: after the HTTP listener binds (`onServerStart` waiting on `context.cockpitOrigin`),
 *     so an app built with `createApp` and no listener starts no boot index;
 *   - lazily opened project: when its context is built (`onProjectContextBuilt`).
 */
export const reportsServerHook: ServerHookDefinition = {
  id: 'reports',
  onProjectContextBuilt(project, context) {
    if (project === context.projects.boot) return;
    if (!project.store.unavailable) reportsIndex(project.store).start();
  },
  async onServerStart(context, start) {
    const origin = await context.cockpitOrigin;
    if (!origin || start.stopped()) return;
    const boot = context.projects.boot;
    if (boot && !boot.store.unavailable) reportsIndex(boot.store).start();
  },
};
