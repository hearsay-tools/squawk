/**
 * The bundled Preview feature (spec 2026-12-12-empty-layer-baseline, S1): a task's live preview of
 * its dev servers and the browser the agent drives (#781, hearsay-tools/cezarion#784). On by
 * default; `HSQ_PREVIEW` (else `CEZ_PREVIEW`) other than `1` turns it off. It registers solely
 * through `SquawkPluginApi`; nothing outside this folder imports it, so the core runs without it.
 *
 * - `squawk_preview_serve` / `squawk_preview_stop`, after the core tools and before the session task tools
 * - the session's CDP address, revoked with the session's tools
 * - the `preview` capability, which core answers `false` while this folder is absent
 * - one process-wide host, started before any store opens or recovers, closed at shutdown
 * - the pane and agent CDP WebSocket routes on the server's one upgrade router
 * - store exits: settled execution end, history deletion, crash sweeps and agent markers
 * - an awaited, best-effort release before git removes the task's checkout
 */
import type { CapabilityDefinition, LaunchPartDefinition, RemovalRelease, ServerHookDefinition, SquawkPluginApi } from '@hearsay-tools/squawk/plugin';
import { previewAgentTools } from './agent-tools.ts';
import { previewLaunchPart } from './launch-part.ts';
import { armPreview, sweepRegisteredPreviewLeftovers } from './lifecycle.ts';
import { createPreviewSockets } from './preview-sockets.ts';
import { closePreviewRuntime, previewRuntime, previewRuntimeClosing, servedPreviewEnabled, startPreviewRuntime } from './runtime.ts';

/** Health's `capabilities.preview` and core's child env bit: the served environment's bit, only
 *  while this folder is loaded. */
export const previewCapability: CapabilityDefinition = {
  name: 'preview',
  evaluate: ({ env }) => servedPreviewEnabled(env),
};

/** A checkout is going: stop the task's servers and close its browser first, and fence the
 *  checkout until the removal ends. Never a veto. */
export const previewRemovalRelease: RemovalRelease = {
  name: 'preview',
  beforeRemove: async target => previewRuntime()?.host?.beginRemoval(target),
};

export const previewServerHook: ServerHookDefinition = {
  id: 'preview',
  onServeBoot: context => { startPreviewRuntime(context); },
  onServeClose: () => closePreviewRuntime(),
  // Every registered project's crash leftovers once projects are prepared, even with Preview off.
  onServerStart: (_context, start) => {
    void start.projectsReady.then(all => sweepRegisteredPreviewLeftovers(all, previewRuntime()?.host)).catch(() => 0);
  },
  // Shutdown closes every pane before contexts are disposed, so a disposal never reads as a removal.
  onServerStop: () => { void closePreviewRuntime(); },
  // Before recovery: marker repair, the crash sweep and the store-driven exits.
  onProjectStoreOpened: project => { armPreview(project.store, project.dataDir, previewRuntime()?.host); },
  // A removed project's dev servers and browsers go with it; another project's entries stay.
  onProjectContextDisposed: project => {
    const host = previewRuntime()?.host;
    if (!host || previewRuntimeClosing()) return;
    void host.releaseStore(project.store).catch(() => undefined);
  },
  upgradeRoutes: context => createPreviewSockets({ ...context, host: previewRuntime()?.host }),
};

export const previewLaunchParts: readonly LaunchPartDefinition[] = [previewLaunchPart];

export default function setup(api: SquawkPluginApi): void {
  for (const tool of previewAgentTools) api.registerAgentTool(tool);
  for (const part of previewLaunchParts) api.registerLaunchPart(part);
  api.registerCapability(previewCapability);
  api.registerServerHook(previewServerHook);
  api.registerRemovalSlots({ releases: [previewRemovalRelease] });
}
