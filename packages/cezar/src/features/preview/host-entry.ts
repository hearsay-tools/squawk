import type { PreviewQuality, PreviewServer, PreviewStateMessage } from '@hearsay-tools/squawk/plugin/contract';
import type { BrowserExit, BrowserHandle } from './browser-launch.ts';
import { ChromiumError } from './chromium.ts';
import type { AgentCdpLink } from './cdp-proxy.ts';
import type { DevServer, DevServerState } from './dev-server.ts';
import type { RunContext } from './host.ts';
import type { PreviewSession, Viewer } from './session.ts';

/** The host's per-run state and the small helpers that read or update it (moved verbatim from `host.ts`). */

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
  /** Every owned server stopped, and the browser and any launch it closed exited. */
  readonly done: Promise<void>;
  /** The execution revision whose settlement this teardown is: a duplicate end of it joins. */
  settledRevision?: number | undefined;
};

export type RunEntry = {
  /** The context the entry was opened with; never rewritten by a later open. */
  readonly ctx: RunContext;
  /** The run's execution revision when the entry opened: an older settled end leaves it alone. */
  readonly execution: number;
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
  /** The `targetGen` that last asked for the launch in flight: only that target hears its end. */
  launchFor?: number | undefined;
  /** An agent connection waits on the launch in flight: its failure stays for the agent's next ask. */
  agentAwaitsLaunch?: true | undefined;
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
  /** Exits of every browser this entry closed and that is still exiting (bounded). */
  exits: Set<Promise<void>>;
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

/** The pane's state for a launch that failed other than a missing binary. A timeout or an early
 *  exit says why first: Chromium's own stderr is often unrelated noise. */
export function launchFailureState(error: unknown, serverUp: boolean): PreviewStateMessage {
  if (error instanceof ChromiumError && error.kind === 'sandbox') return { t: 'state', stage: 'sandbox-failed', stderrTail: error.stderrTail };
  const stderrTail = error instanceof ChromiumError
    ? [error.message, error.stderrTail].filter(Boolean).join('\n')
    : error instanceof Error ? error.message : String(error);
  return {
    t: 'state',
    stage: 'browser-exited',
    reason: error instanceof ChromiumError && error.kind === 'timeout' ? 'timeout' : 'exited',
    ...(error instanceof ChromiumError && error.signal ? { signal: error.signal } : {}),
    ...(error instanceof ChromiumError && error.exitCode !== undefined ? { exitCode: error.exitCode } : {}),
    stderrTail,
    serverUp,
  };
}

/** The pane's state once a running Chromium died under Squawk. */
export function browserExitState(exit: BrowserExit, serverUp: boolean): PreviewStateMessage {
  return {
    t: 'state',
    stage: 'browser-exited',
    reason: 'exited',
    ...(exit.signal ? { signal: exit.signal } : {}),
    ...(exit.exitCode !== undefined ? { exitCode: exit.exitCode } : {}),
    stderrTail: exit.stderrTail,
    serverUp,
  };
}

/** A resumed pane whose run another tab took since: that tab keeps it. */
export function heldByAnotherTab(entry: RunEntry, viewer: Viewer, viewerId: string | undefined): boolean {
  if (entry.viewerId !== undefined && entry.viewerId !== viewerId) return true;
  return !!entry.viewer && entry.viewer !== viewer && (!viewerId || entry.viewerId !== viewerId);
}

/** The server the pane shows is up or adopted. */
export function serverUp(entry: RunEntry): boolean {
  const server = entry.port === undefined ? undefined : entry.servers.get(entry.port);
  return server === 'adopted' || server?.state === 'up';
}

/** Where a server's page reopens: the page the owner was last on when it is this server's, else the registered root. */
export function serverPage(entry: RunEntry, server: PreviewServer): string {
  const root = serverUrl(server);
  const last = entry.session?.url ?? entry.lastUrl;
  return last && sameOrigin(last, root) ? last : root;
}

/** `preview.server-state`, on transitions only. A run already deleted takes no events. */
export function recordState(entry: RunEntry, port: number, state: DevServerState, dev: DevServerLike): void {
  const { runId, store } = entry.ctx;
  if (!store.getRun(runId)) return;
  const reason = dev.stopReason;
  store.eventLog.appendEvent(runId, {
    type: 'preview.server-state',
    port,
    state,
    ...(state === 'exited' && dev.exitCode !== undefined ? { exitCode: dev.exitCode } : {}),
    ...(state === 'stopped' && (reason === 'user' || reason === 'idle') ? { reason } : {}),
  });
}

/**
 * Makes `session` the one the pane streams, with its URL. The viewer is attached only on a change:
 * `claim` already attached it to the current session, and a second attach restarts its screencast.
 */
export function streamFrom(entry: RunEntry, session: PreviewSession): void {
  const viewer = entry.viewer;
  const changed = entry.session !== session;
  if (changed) {
    if (viewer) entry.session?.detach(viewer);
    entry.session = session;
  }
  entry.lastUrl = session.url ?? entry.lastUrl;
  if (!viewer) return;
  if (session.url) viewer.send({ t: 'url', url: session.url });
  if (changed) session.attach(viewer, entry.viewerDpr);
}

/** The browser is going: no page of it is home, followed or the agent's any more. */
export function forgetPages(entry: RunEntry): void {
  entry.followed?.off();
  entry.followed = entry.home = entry.agentTarget = undefined;
}

export function clearIdle(entry: RunEntry): void {
  clearTimeout(entry.idleTimers.server);
  clearTimeout(entry.idleTimers.browser);
  entry.idleTimers = {};
}
