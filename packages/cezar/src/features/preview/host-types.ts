import type { PreviewQuality, PreviewServer } from '@hearsay-tools/squawk/plugin/contract';
import type { SpawnScope } from '../../core/spawn-scope.ts';
import type { Home } from '../../home/home.ts';
import type { RunAccess, RunEventLog, RunLookup, TaskExecutions } from '../../runs/ports.ts';
import type { BrowserHandle } from './browser-launch.ts';
import type { AgentCdpLink } from './cdp-proxy.ts';
import type { DevServerLike } from './host-entry.ts';
import type { Viewer } from './session.ts';

/** The preview host's public and internal shapes (moved verbatim from `host.ts`). */

export type RunContext = {
  runId: string;
  title: string;
  worktreePath: string;
  dataDir: string;
  store: RunLookup & { readonly eventLog: Pick<RunEventLog, 'appendEvent'> } & Partial<{ readonly claims: Pick<RunAccess, 'writeRefusal'>; readonly taskExecutions: Pick<TaskExecutions, 'spawnScope'> }>;
};

export type PreviewTarget = { port: number } | { url: string } | { agent: true };


/**
 * One agent session's right to drive its run's browser (hearsay-tools/cezarion#784). The token is
 * the secret in `HSQ_PREVIEW_CDP_URL`; `revoke` (the session's tool capability ending) closes every
 * socket it opened. `context` is read at each connection: undefined (no worktree) refuses it.
 */
export type AgentGrant = { token: string; revoke(): void };
export type GrantEntry = { runId: string; context: () => RunContext | undefined; links: Set<AgentCdpLink> };
/** Why an agent connection was refused, for the proxy route's close reason. */
export type AgentRefusal = { refused: string };

export type OpenOptions = { viewerId?: string | undefined; resume?: boolean | undefined; restored?: true | undefined; quality?: PreviewQuality | undefined; dpr?: number | undefined };

export type PreviewHostDeps = {
  home: Home;
  probe?: (port: number) => Promise<boolean>;
  createServer?: (opts: { server: PreviewServer; worktreePath: string; dir: string; scope?: SpawnScope | undefined }) => DevServerLike;
  /** `shutdown` aborts when the host closes: the browser then ends within the shutdown's time. */
  launchBrowser?: (profileDir: string, shutdown: AbortSignal) => Promise<BrowserHandle>;
  download?: (opts: { signal: AbortSignal; onProgress(received: number, total: number): void }) => Promise<string>;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  arch?: string;
  /** /etc/os-release, for the install command. */
  osRelease?: () => string;
};

/** Who asked for a download, and on which target: only that viewer, still on it, is answered. */
export type DownloadDemand = { readonly viewer: Viewer | undefined; readonly generation: number };
