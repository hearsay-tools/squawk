import { existsSync } from 'node:fs';
import { previewStopRequestSchema, previewServeRequestSchema, type PreviewStopRequest, type PreviewStopResult, type PreviewServeRequest, type PreviewServeResult } from '@hearsay-tools/squawk/plugin/contract/preview';
import type { AgentToolSession } from '../../ci-wait/tool-registry.ts';
import { previewStopResult, previewResult, validateRegistration, type PreviewHostLike } from './registration.ts';

/** What a preview tool call acts with: the caller's own run, the process host and the cockpit port. */
export interface PreviewToolContext {
  readonly session: Pick<AgentToolSession, 'runId' | 'run' | 'disposed'>;
  readonly host: PreviewHostLike | undefined;
  /** The cockpit's own port; `undefined` while a served process has not bound it. */
  readonly cockpitPort: (() => number | undefined) | undefined;
  /** Preview as the served environment resolved it; outside a serve process, the process env's. */
  readonly enabled: boolean;
}

export async function stopPreviewServer(tool: PreviewToolContext, request: PreviewStopRequest, signal?: AbortSignal): Promise<PreviewStopResult> {
  const { session, host: preview } = tool;
  const runId = session.runId;
  const parsed = previewStopRequestSchema.parse(request);
  if (!tool.enabled) return previewStopResult('preview_disabled');
  if (!preview) return previewStopResult('headless');
  if (session.disposed() || signal?.aborted) return previewStopResult('unavailable');
  const run = session.run.read();
  if (!run?.worktreePath || !existsSync(run.worktreePath)) return previewStopResult('worktree_missing');
  const owner = preview.portOwner(parsed.port);
  if (owner && owner.runId !== runId) return previewStopResult('port_held');
  if (!run.previewServers?.some(server => server.port === parsed.port)) return previewStopResult('not_registered');
  return preview.stopPreview(runId, parsed, signal);
}

/**
 * #781: record a dev server the agent registered. One probe at registration becomes
 * `answeredAtRegistration`; the run is re-validated after it, since the probe awaits. The run is
 * the session's own, never one named in the tool input.
 */
export async function registerPreviewServer(tool: PreviewToolContext, request: PreviewServeRequest, signal?: AbortSignal): Promise<PreviewServeResult> {
  const { session, host: preview, cockpitPort } = tool;
  const runId = session.runId;
  const parsed = previewServeRequestSchema.parse(request);
  const validate = () => {
    const run = session.run.read();
    const owner = preview?.portOwner(parsed.port);
    const result = validateRegistration({
      request: parsed,
      worktreePath: run?.worktreePath && existsSync(run.worktreePath) ? run.worktreePath : undefined,
      squawkPort: cockpitPort?.(),
      existing: run?.previewServers ?? [],
      owner,
      runId,
      enabled: tool.enabled,
      headless: !preview,
    });
    const withoutWorktree = !!run && !run.worktreePath;
    return { ...result, answer: () => previewResult(result.code, { ...parsed, ownerTitle: owner?.title, withoutWorktree }) };
  };
  const first = validate();
  if (!first.server || !preview) return first.answer();
  // A served process supplies the cockpit port; until it is known, `cezar_port` cannot be
  // checked, so the tool asks for a retry instead.
  if (cockpitPort && cockpitPort() === undefined) return previewResult('unavailable', parsed);
  const answered = await preview.probe(parsed.port).catch(() => false);
  // A session revoked during the probe (cancel, stop) must leave no card behind.
  signal?.throwIfAborted();
  // A session whose manager was disposed during the probe writes nothing.
  if (session.disposed()) return previewResult('unavailable', parsed);
  const checked = validate();
  if (!checked.server) return checked.answer();
  const server = { ...checked.server, answeredAtRegistration: answered };
  const existing = session.run.read()?.previewServers ?? [];
  const previous = existing.find(entry => entry.port === server.port);
  const changed = !!previous && (previous.command !== server.command || previous.cwd !== server.cwd || previous.path !== server.path);
  const previewServers = checked.code === 'replaced'
    ? existing.map(entry => entry.port === server.port ? server : entry)
    : [...existing, server];
  session.run.update({ previewServers });
  session.run.appendEvent({ type: 'preview.server-registered', server });
  // A copy Squawk runs from the old command must not keep answering for the new registration.
  if (changed) await preview.replaced(runId, server.port).catch(() => {});
  return checked.answer();
}
