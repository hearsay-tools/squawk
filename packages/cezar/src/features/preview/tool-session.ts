import type { SquawkToolHandlers } from '../../ci-wait/controller.ts';
import type { AgentToolSession } from '../../ci-wait/tool-registry.ts';
import { registerPreviewServer, stopPreviewServer, type PreviewToolContext } from './run-tools.ts';
import { previewRuntime } from './runtime.ts';
import { previewToolEnabled } from './tool-env.ts';

/** The context of one call: the session's own run, and the process host as it is now. */
function callContext(session: AgentToolSession): PreviewToolContext {
  const runtime = previewRuntime();
  return { session, host: runtime?.host, cockpitPort: runtime?.cockpitPort, enabled: runtime ? runtime.enabled : previewToolEnabled() };
}

/** Bind the trusted run identity before the tool accepts model input. */
export function previewSessionHandlers(session: AgentToolSession): Pick<SquawkToolHandlers, 'registerPreview' | 'stopPreview'> {
  return {
    registerPreview: (request, signal) => registerPreviewServer(callContext(session), request, signal),
    stopPreview: (request, signal) => stopPreviewServer(callContext(session), request, signal),
  };
}
