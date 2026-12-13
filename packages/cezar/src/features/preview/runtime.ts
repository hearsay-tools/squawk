import type { ServeBootContext } from '../../core/server-hook-registry.ts';
import type { Home } from '../../home/home.ts';
import { PreviewHost } from './host.ts';
import { previewToolEnabled } from './tool-env.ts';

/**
 * The one Preview host of a serve process (#781): ports are host-global, so every project's
 * sessions and panes share it. `onServeBoot` starts it before any store opens or recovers; it
 * exists only when the served environment enables Preview. Browser state (Chromium, CDP, grants,
 * stream, markers) lives in the host; this module only holds it for the registrations.
 */
export interface PreviewRuntime {
  /** Absent when the served environment disables Preview: tools answer `preview_disabled`, sockets 404. */
  readonly host: PreviewHost | undefined;
  /** Preview resolved once for the served environment. */
  readonly enabled: boolean;
  /** The cockpit's own port, which no dev server may register. */
  readonly cockpitPort: () => number | undefined;
}

interface RuntimeState extends PreviewRuntime {
  closing?: Promise<void> | undefined;
}

let current: RuntimeState | undefined;
/** The served environment's bit, fixed at serve boot until that runtime's close ends. */
let served: boolean | undefined;

/**
 * Whether Preview is on: the served bit while a serve process booted its runtime, so a profile env
 * or a later `process.env` change cannot contradict it; otherwise `env` (`hsq run`, whose launch
 * env carries core's effective bit).
 */
export function servedPreviewEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return served ?? previewToolEnabled(env);
}

export type CreatePreviewHost = (home: Home) => PreviewHost;

/** Start the process's Preview runtime. A second boot while one is live keeps the first. */
export function startPreviewRuntime(context: ServeBootContext, create: CreatePreviewHost = home => new PreviewHost({ home })): PreviewRuntime {
  if (current && !current.closing) return current;
  const enabled = previewToolEnabled(context.env);
  served = enabled;
  // Enabling alone starts no browser, download or dev server: the host starts each on demand.
  current = { host: enabled ? create(context.home) : undefined, enabled, cockpitPort: context.cockpitPort };
  return current;
}

/** The live runtime, or undefined outside a serve process (`hsq run`) and after close began. */
export function previewRuntime(): PreviewRuntime | undefined {
  return current && !current.closing ? current : undefined;
}

/** True while the runtime closes: a project disposal then leaves teardown to the close. */
export function previewRuntimeClosing(): boolean {
  return current?.closing !== undefined;
}

/**
 * Close the host: every run released and every pane closed. A second call joins the first. The
 * runtime is forgotten once the close ends, so a later boot starts a fresh one.
 */
export function closePreviewRuntime(): Promise<void> {
  const state = current;
  if (!state) return Promise.resolve();
  state.closing ??= (state.host?.close() ?? Promise.resolve()).catch(() => undefined).finally(() => {
    if (current === state) {
      current = undefined;
      served = undefined;
    }
  });
  return state.closing;
}
