import type { ServerHookDefinition } from '@hearsay-tools/squawk/plugin';
import { reportsIndex } from './reports-index.ts';

const CONTENT_OFF_KEY = 'reports:cockpit-items-content-off';

/**
 * Starts the reports index at the two moments of today:
 *   - boot project: after the HTTP listener binds (`onServerStart` waiting on `context.cockpitOrigin`),
 *     so an app built with `createApp` and no listener starts no boot index;
 *   - lazily opened project: when its context is built (`onProjectContextBuilt`).
 *
 * Also relays report content changes onto `notifyCockpitTaskItemsChanged` so open task pages
 * refresh their report tabs and artifact lists live without a feature-specific client fence.
 */
export const reportsServerHook: ServerHookDefinition = {
  id: 'reports',
  onProjectContextBuilt(project, context) {
    if (project.store.unavailable) return;
    const index = reportsIndex(project.store);
    const off = index.onContentChange((runId) => {
      context.notifyCockpitTaskItemsChanged(project.id, runId, { invalidateArtifacts: true });
    });
    project.state.set(CONTENT_OFF_KEY, off);
    if (project !== context.projects.boot) index.start();
  },
  onProjectContextDisposed(project) {
    const off = project.state.get<() => void>(CONTENT_OFF_KEY);
    if (off) {
      off();
      project.state.delete(CONTENT_OFF_KEY);
    }
  },
  async onServerStart(context, start) {
    const origin = await context.cockpitOrigin;
    if (!origin || start.stopped()) return;
    const boot = context.projects.boot;
    if (boot && !boot.store.unavailable) reportsIndex(boot.store).start();
  },
};
