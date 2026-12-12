import { existsSync } from 'node:fs';
import type { RunContext } from './host.ts';

/**
 * The agent's preview browser address (hearsay-tools/cezarion#784, spec
 * 2026-10-26-preview-agent-cdp): the cockpit's own bound origin as `ws:`, at the CDP proxy route,
 * with the grant's token. Undefined when the origin is not a URL.
 */
export function previewCdpUrl(cockpitOrigin: string, token: string): string | undefined {
  let address: URL;
  try {
    address = new URL(cockpitOrigin);
  } catch {
    return undefined;
  }
  address.protocol = address.protocol === 'https:' ? 'wss:' : 'ws:';
  address.pathname = `/api/v1/preview/cdp/${token}`;
  address.search = address.hash = '';
  return address.toString();
}

/** The preview host's view of a run with a live worktree, read when the agent connects. */
export function previewRunContext(store: RunContext['store'], dataDir: string, runId: string): RunContext | undefined {
  const run = store.getRun(runId);
  if (!run?.worktreePath || !existsSync(run.worktreePath)) return undefined;
  return { runId, title: run.title, worktreePath: run.worktreePath, dataDir, store };
}
