import type { PreviewQuality, PreviewServer, PreviewStateMessage } from '@open-mercato/cezar-contract';
import type { BrowserHandle } from './browser-launch.ts';
import type { AgentCdpLink } from './cdp-proxy.ts';
import type { DevServer, DevServerState } from './dev-server.ts';
import type { RunContext } from './host.ts';
import type { PreviewSession, Viewer } from './session.ts';

/** The host's per-run state and the small helpers that read it (moved verbatim from `host.ts`). */

/** What the host uses of a `DevServer`: its state, its controls and its two events. */
export type DevServerLike = Pick<DevServer, 'state' | 'attempts' | 'exitCode' | 'stopReason' | 'start' | 'stop' | 'keepWaiting' | 'logTail'> & {
  on(event: 'state', listener: (state: DevServerState) => void): unknown;
  on(event: 'attempt', listener: (attempts: number) => void): unknown;
};


export type ServerEntry = DevServerLike | 'adopted';

/** Why an entry is torn down. A stronger reason that joins a teardown in flight replaces the weaker
 *  one for the viewer: settlement < worktree removal < shutdown. */
export type TeardownReason = 'settled' | 'removed' | 'shutdown';
export const TEARDOWN_RANK: Record<TeardownReason, number> = { settled: 0, removed: 1, shutdown: 2 };

/** One entry's teardown: started once, joined by every later end, stop, release or close. */
export type Teardown = {
  reason: TeardownReason;
  /** The browser and launch this teardown closed; a history deletion waits for both to exit. */
  readonly browser: BrowserHandle | undefined;
  readonly launching: Promise<PreviewSession | undefined> | undefined;
  readonly done: Promise<void>;
};

export type RunEntry = {
  ctx: RunContext;
  servers: Map<number, ServerEntry>;
  startedAt: Map<number, string>;
  approvals: Map<number, PreviewServer>;
  session?: PreviewSession | undefined;
  browser?: BrowserHandle | undefined;
  launching?: Promise<PreviewSession | undefined> | undefined;
  /** Bumped whenever the browser is closed on purpose, so a launch in flight knows it lost. */
  browserGen: number;
  /** Bumped by every open and every show: a show still waiting for Chromium navigates only if
   *  nothing newer asked for the pane since. */
  targetGen: number;
  /** Chromium died or would not start: shown until `retryBrowser`, never relaunched on its own. */
  browserFailure?: PreviewStateMessage | undefined;
  viewer?: Viewer | undefined;
  /** Retained across detach so a background tab cannot steal a newer viewer on resume. */
  viewerId?: string | undefined;
  /** The registered port the viewer is looking at; undefined for a typed URL. */
  port?: number | undefined;
  /** The stream mode the viewer chose (hearsay-tools/cezarion#2066). Every session of the run reads it at each start. */
  quality: PreviewQuality;
  /** Latest viewer ratio, shared by sessions when the pane switches pages. */
  viewerDpr?: number | undefined;
  lastUrl?: string | undefined;
  adopted: boolean;
  idleTimers: { server?: NodeJS.Timeout | undefined; browser?: NodeJS.Timeout | undefined };
  released: boolean;
  /** Set when `released` is: the teardown every later end joins. */
  teardown?: Teardown | undefined;
  /** Agent CDP connections: each is demand for the browser, like a viewer (hearsay-tools/cezarion#784). */
  agents: Set<AgentCdpLink>;
  /** The session on the page Chromium opened at launch: what a registered server or a typed URL loads in. */
  home?: PreviewSession | undefined;
  /** The page the agent last created, attached to or brought to front. */
  agentTarget?: string | undefined;
  /** The pane asked for the agent's page, and follows it while no other target is asked for. */
  followAgent: boolean;
  /** Squawk's own session on the agent's page, while that page is not the home page. */
  followed?: { targetId: string; session: PreviewSession; off: () => void } | undefined;
};

export const live = (server: ServerEntry | undefined): server is DevServerLike =>
  server !== undefined && server !== 'adopted' && server.state !== 'exited' && server.state !== 'stopped';
export const owned = (server: ServerEntry | undefined): server is DevServerLike => server !== undefined && server !== 'adopted';
export const serverUrl = (server: PreviewServer) => `http://localhost:${server.port}${server.path ?? '/'}`;

export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}
