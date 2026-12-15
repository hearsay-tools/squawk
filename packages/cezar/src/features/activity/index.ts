/**
 * The bundled Activity feature (spec 2026-11-05-live-activity-view; spec
 * 2026-12-12-empty-layer-baseline, S2): the live view of every task's latest tool call, waits,
 * requests and CI progress. A projection of store events, never a launch dependency. It registers
 * solely through `SquawkPluginApi`; nothing outside this folder imports it, so the core runs
 * without it.
 *
 * - the `activity` capability, which health omits while this folder is absent
 * - a store hook: each served store feeds the process's tool tracker from the moment it opens,
 *   before recovery, and its close detaches it
 * - `GET /api/v1/workspace/activity` (workspace-scoped, optional `project`)
 * - the live topics `activity:workspace` and `activity:project:<id>`, both trusted-only
 */
import type { CapabilityDefinition, ServerHookDefinition, SquawkPluginApi } from '@hearsay-tools/squawk/plugin';
import { activityHttpRoute } from './routes.ts';
import { releaseActivityService } from './service.ts';
import { activityProjectTopic, activityWorkspaceTopic } from './topic.ts';
import { activityTracker } from './tracker.ts';

/** Health's `capabilities.activity`: the cockpit offers the Activity views only while it is true. */
export const activityCapability: CapabilityDefinition = {
  name: 'activity',
  evaluate: () => true,
};

export const activityServerHook: ServerHookDefinition = {
  id: 'activity',
  // Once per served store, boot and lazy projects alike, before recovery. Its close detaches it.
  onProjectStoreOpened: (project) => { activityTracker().attach(project.store); },
  // The server's CI registry plugs go with it; the socket hub closes the topics.
  onServerStop: (context) => { releaseActivityService(context); },
};

export default function setup(api: SquawkPluginApi): void {
  api.registerCapability(activityCapability);
  api.registerServerHook(activityServerHook);
  api.registerHttpRoute(activityHttpRoute);
  api.registerLiveTopic(activityWorkspaceTopic);
  api.registerLiveTopic(activityProjectTopic);
  api.registerCockpitNavigation({
    id: 'activity', label: 'Activity', icon: 'activity', scope: 'project', order: 20, mobile: 'tab',
    target: { kind: 'page', path: '/activity' },
  });
  api.registerCockpitNavigation({
    id: 'all-activity', label: 'All activity', icon: 'activity', scope: 'workspace', order: 20,
    target: { kind: 'page', path: '/activity' },
  });
}
