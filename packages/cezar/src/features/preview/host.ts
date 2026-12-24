import { runDataDir } from '../../legacy-runs.ts';
import { fallbackProjectWriteError } from '../../project-paths.ts';
import { randomBytes } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { automaticOpen, executionRevision, executionSettled, OpenGate, RemovalFences, type OpenRequest, SettledEnds, type PreviewRemovalTarget } from './host-ownership.ts';
export type { PreviewRemovalTarget } from './host-ownership.ts';
import type { PreviewStopRequest, PreviewStopResult, PreviewClientMessage, PreviewServer, PreviewServerMessage } from '@hearsay-tools/squawk/plugin/contract';

import type { RunLookup } from '../../runs/ports.ts';
import { recordAgentBrowser } from './agent-marker.ts';
import { ChromiumMissingError, launchBrowser, readOsRelease, waitForExit, type BrowserExit, type BrowserHandle } from './browser-launch.ts';
import { AgentCdpLink, type AgentClient } from './cdp-proxy.ts';
import { ChromiumError, downloadChromium, installCommand } from './chromium.ts';
import { DevServer, probePort, type DevServerState, type DevServerStopReason } from './dev-server.ts';
import { previewStopResult, type PreviewHostLike } from './registration.ts';
import { PreviewSession, type Viewer } from './session.ts';
import { openPageSession } from './host-pages.ts';
import { normalizePreviewUrl } from './url.ts';
import { browserExitState, heldByAnotherTab, launchFailureState, live, recordState, serverPage, streamFrom, forgetPages, clearIdle, serverUp, owned, sameOrigin, serverUrl, TEARDOWN_RANK, type DevServerLike, type RunEntry, type ServerEntry, type Teardown, type TeardownReason } from './host-entry.ts';
export type { DevServerLike } from './host-entry.ts';
/**
 * The workspace-wide preview host (#781, spec 2026-10-02-live-preview-v1): one per server process,
 * because ports are host-global. Keyed by run id, it owns every cezar-started dev server and every
 * task's Chromium, and every exit in the spec's lifecycle table: idle timers, release on worktree
 * removal or run deletion, and shutdown. It starts commands only on owner approval or agent reuse of that unchanged approval.
 */

export const PREVIEW_SERVER_IDLE_MS = 15 * 60_000;
export const PREVIEW_BROWSER_IDLE_MS = 2 * 60_000;

export { ChromiumMissingError, type BrowserExit, type BrowserHandle };
export type { AgentGrant, AgentRefusal, PreviewHostDeps, PreviewTarget, RunContext } from './host-types.ts';
import { chromiumMissingState, SharedDownload } from './host-download.ts';
import type { AgentGrant, AgentRefusal, DownloadDemand, GrantEntry, OpenOptions, PreviewHostDeps, PreviewTarget, RunContext } from './host-types.ts';

export class PreviewHost implements PreviewHostLike {
  private readonly stopping = new Map<DevServerLike, Promise<boolean>>();
  private readonly entries = new Map<string, RunEntry>();
  private readonly grants = new Map<string, GrantEntry>();
  private readonly settledEnds = new SettledEnds();
  /** No open, launch, agent connection or server start on a fenced checkout until its removal ends. */
  private readonly removals = new RemovalFences();
  /** Set by `close`: nothing new starts once the host is closing. */
  private closed = false;
  /** Aborted by `close`: ends every browser this host launched, whatever state it is in. */
  private readonly shutdown = new AbortController();
  /** Stores whose project closed or was disposed: their contexts are never admitted again. */
  private readonly deadStores = new WeakSet<object>();
  /** Which open is newest per run, and which viewers left: a waiting open checks both. */
  private readonly opens = new OpenGate();
  private readonly deps: Required<Omit<PreviewHostDeps, 'env' | 'platform' | 'arch' | 'home'>> & { env: NodeJS.ProcessEnv; platform: string; arch: string };
  /** Chromium lands in one shared cache, so there is one download for the whole host. */
  private readonly downloads = new SharedDownload<RunEntry>({
    download: options => this.deps.download(options),
    wanted: (entry, demand) => this.stillWanted(entry, demand),
    progress: (entry, received, total) => this.tell(entry, { t: 'downloadProgress', received, total }),
  });

  constructor(deps: PreviewHostDeps) {
    const env = deps.env ?? process.env;
    this.deps = {
      probe: deps.probe ?? probePort,
      createServer: deps.createServer ?? (opts => new DevServer(opts)),
      launchBrowser: deps.launchBrowser ?? ((profileDir, shutdown) => launchBrowser(profileDir, env, deps.home, shutdown)),
      download: deps.download ?? (opts => downloadChromium({ ...opts, cacheDir: deps.home.cache })),
      osRelease: deps.osRelease ?? readOsRelease,
      env,
      platform: deps.platform ?? process.platform,
      arch: deps.arch ?? process.arch,
    };
  }

  /**
   * A pane asks for a server or a URL. A registered port is probed again now: answering is
   * adopted and streamed, silent asks for approval. Nothing here spawns a command.
   */
  async open(ctx: RunContext, viewer: Viewer, target: PreviewTarget, options: OpenOptions = {}): Promise<void> {
    return this.openAs(ctx, viewer, target, options, this.opens.request(viewer));
  }

  private async openAs(ctx: RunContext, viewer: Viewer, target: PreviewTarget, options: OpenOptions, request: OpenRequest): Promise<void> {
    if (this.closed) return;
    if (!this.admits(ctx)) return viewer.send({ t: 'state', stage: 'worktree-removed' });
    const existing = this.entries.get(ctx.runId);
    const automatic = automaticOpen(options);
    if (existing?.teardown) {
      // A pane reconnecting on its own after a settlement or removal it missed sees that end; only
      // an explicit open starts again, and only once the cleanup (browser exit included) is done.
      if (automatic) return viewer.send({ t: 'state', stage: existing.teardown.reason === 'settled' ? 'settled' : 'worktree-removed' });
      // Also a replacement store's open: the old entry's processes and profile drain first.
      this.opens.admit(ctx.runId, request);
      await existing.teardown.done;
      // A viewer that left, or a newer open, while the cleanup ran: nothing starts for this one.
      if (!this.opens.wanted(ctx.runId, viewer, request)) return;
      return this.openAs(ctx, viewer, target, options, request);
    }
    if (!existing && automatic && executionSettled(ctx)) return viewer.send({ t: 'state', stage: 'settled' });
    const entry = this.entryFor(ctx);
    if (!entry) return viewer.send({ t: 'state', stage: 'worktree-removed' });
    if (options.resume && heldByAnotherTab(entry, viewer, options.viewerId)) {
      viewer.send({ t: 'replaced', by: entry.viewer?.userAgent ?? 'another tab' });
      viewer.close(4001, 'replaced');
      return;
    }
    this.opens.admit(ctx.runId, request);
    entry.viewerId = options.viewerId;
    entry.quality = options.quality ?? 'normal';
    entry.viewerDpr = options.dpr;
    this.claim(entry, viewer);
    // The viewer that was already attached keeps its stream: only a changed mode restarts it.
    void entry.session?.refreshQuality().catch(() => {});
    // Whatever this open shows, a show still waiting on Chromium for an older target is stale.
    entry.targetGen += 1;
    if ('agent' in target) {
      entry.port = undefined;
      return this.showAgentPage(entry);
    }
    // A server or a URL loads in Squawk's own page; the agent's tab is left as it is.
    this.leaveAgentPage(entry);
    if ('url' in target) return this.openUrl(entry, target.url);
    return this.openPort(entry, viewer, target.port);
  }

  private async openUrl(entry: RunEntry, raw: string): Promise<void> {
    let url: string;
    try {
      url = normalizePreviewUrl(raw);
    } catch {
      return;
    }
    entry.port = undefined;
    return this.show(entry, url, false);
  }

  private async openPort(entry: RunEntry, viewer: Viewer, port: number): Promise<void> {
    const server = this.registration(entry, port);
    if (!server) {
      entry.port = undefined;
      return this.show(entry, `http://localhost:${port}/`, false);
    }
    entry.port = server.port;
    const current = entry.servers.get(server.port);
    // A terminal state can precede process-group teardown. Keep its owned identity until stop settles.
    if (live(current) || (owned(current) && this.stopping.has(current))) return this.report(entry, server.port, current);
    // Another task's server would answer the probe: streaming it here would show that task's app.
    if (this.heldByOther(entry, server)) return;
    const generation = entry.targetGen;
    const answering = await this.deps.probe(server.port).catch(() => false);
    // A newer open of this port by the same viewer has its own probe: an older answer never wins.
    if (entry.targetGen !== generation || !this.stillProbing(entry, viewer, server, current)) return;
    if (owned(current) && this.stopping.has(current)) return this.report(entry, server.port, current);
    if (answering) {
      entry.servers.set(server.port, 'adopted');
      return this.showServer(entry, server, true, true);
    }
    if (current === 'adopted') entry.servers.delete(server.port);
    // A server Squawk ran and lost says so, with its log; Start again is the same approval.
    if (owned(current)) return this.report(entry, server.port, current);
    this.tell(entry, { t: 'state', stage: 'needs-approval', server, wasRunning: current === 'adopted' || server.answeredAtRegistration });
  }

  /**
   * After an open's probe: the same live entry, viewer, port and server state, the same
   * registration, a usable checkout and no other owner of the port. Says why to the pane when the
   * checkout or the port is the reason.
   */
  private stillProbing(entry: RunEntry, viewer: Viewer, server: PreviewServer, current: ServerEntry | undefined): boolean {
    if (entry.released || this.entries.get(entry.ctx.runId) !== entry || entry.viewer !== viewer) return false;
    if (entry.port !== server.port || entry.servers.get(server.port) !== current) return false;
    const still = this.registration(entry, server.port);
    if (!still || still.command !== server.command || still.cwd !== server.cwd || still.path !== server.path) return false;
    if (!this.admits(entry.ctx)) {
      this.tell(entry, { t: 'state', stage: 'worktree-removed' });
      return false;
    }
    // The run's own server still stopping keeps the port; only another run's owner refuses it.
    if (this.portOwner(server.port)?.runId === entry.ctx.runId) return true;
    return !this.heldByOther(entry, still);
  }

  /** The owner's approval, also reused by stopPreview after checking the saved approval. */
  async run(runId: string, port: number): Promise<void> {
    const entry = this.entries.get(runId);
    const server = entry && this.registration(entry, port);
    if (!entry || entry.released || this.closed || !server || live(entry.servers.get(port))) return;
    if (!this.admits(entry.ctx)) return this.tell(entry, { t: 'state', stage: 'worktree-removed' });
    // A run this store may not write (another process's, or read from .ai/squawk/) reserves nothing.
    const refusal = fallbackProjectWriteError(entry.ctx.worktreePath) ?? entry.ctx.store.claims?.writeRefusal(runId);
    if (refusal) return this.tell(entry, { t: 'state', stage: 'server-exited', server, exitCode: null, logTail: refusal });
    const previous = entry.servers.get(port);
    if (owned(previous) && this.stopping.has(previous)) return;
    if (this.heldByOther(entry, server)) return;
    // Every task's preview server starts in its task scope so delete/remove-worktree stops it,
    // without entering `.processes.json` so a live preview does not block Continue (E4 S5, B1).
    const scope = entry.ctx.store.taskExecutions?.spawnScope(entry.ctx.runId, { recordExecutionProcess: false });
    const dev = this.deps.createServer({ server, worktreePath: entry.ctx.worktreePath, dir: this.runDir(entry.ctx), scope });
    // A DevServer is born `starting` without emitting it, so the host records that transition, before
    // it reserves the port: a refused record write leaves no live entry and no held port behind.
    try { recordState(entry, port, 'starting', dev); }
    catch (error) { return this.tell(entry, { t: 'state', stage: 'server-exited', server, exitCode: null, logTail: error instanceof Error ? error.message : String(error) }); }
    entry.servers.set(port, dev);
    entry.approvals.set(port, { ...server });
    entry.startedAt.set(port, new Date().toISOString());
    entry.port = port;
    dev.on('state', (state: DevServerState) => this.onServerState(entry, port, dev, state));
    // Attempts reach the pane only; the event log records transitions.
    dev.on('attempt', () => {
      if (entry.servers.get(port) === dev && dev.state === 'starting') this.report(entry, port, dev);
    });
    this.report(entry, port, dev);
    dev.start();
    this.armServerIdle(entry);
  }

  /**
   * The agent re-registered `port` with a different command, cwd or path. A server Squawk runs
   * from the old registration stops, an adoption is forgotten, and a pane on that port is asked
   * to approve the new command: nothing runs it until the owner does.
   */
  async replaced(runId: string, port: number): Promise<void> {
    const entry = this.entries.get(runId);
    if (!entry) return;
    const current = entry.servers.get(port);
    entry.approvals.delete(port);
    // Keep the old process reachable until teardown finishes: release must await it too. A group
    // that outlived the stop stays on the entry, so release tries again.
    if (owned(current) && !(await this.stopServer(current, 'release'))) return;
    if (entry.released) return;
    if (entry.servers.get(port) === current) entry.servers.delete(port);
    if (!entry.viewer || entry.port !== port) return;
    // The checkout went during the stop, with no release yet: the pane hears that, not a prompt.
    if (!this.admits(entry.ctx)) return this.tell(entry, { t: 'state', stage: 'worktree-removed' });
    const server = this.registration(entry, port);
    if (server) this.tell(entry, { t: 'state', stage: 'needs-approval', server, wasRunning: false });
  }

  /** Stops a cezar-owned server: true once its group is gone. An adopted one is not Squawk's to
   *  stop: refused with `false`, as is a stop whose group outlived SIGKILL. */
  async stop(runId: string, port: number, reason: 'user' | 'idle'): Promise<boolean> {
    const dev = this.entries.get(runId)?.servers.get(port);
    if (!live(dev)) return false;
    return this.stopServer(dev, reason);
  }

  /** Whether the stop was overtaken by the run's release or an aborted request. */
  private stopAborted(entry: RunEntry | undefined, signal?: AbortSignal): boolean {
    return !!signal?.aborted || !!entry?.released;
  }

  /** Reuse only the approval attached to this exact owned process, including after a crash. */
  private approvalHolds(entry: RunEntry, port: number, approval: PreviewServer | undefined): boolean {
    const current = this.registration(entry, port);
    return !!approval && entry.approvals.get(port) === approval && !!current
      && current.command === approval.command && current.cwd === approval.cwd && current.path === approval.path;
  }

  /** Starts the stopped server again over its still-valid approval: the port can change hands in between, so every guard is re-checked. */
  private async restartAfterStop(runId: string, entry: RunEntry, port: number, dev: DevServerLike,
    approval: PreviewServer | undefined, signal?: AbortSignal): Promise<PreviewStopResult> {
    // Another process can take the port after stop/crash. Never adopt it or spawn over it.
    const answering = await this.deps.probe(port);
    if (this.stopAborted(entry, signal)) return previewStopResult('unavailable');
    if (!this.approvalHolds(entry, port, approval)) return previewStopResult('approval_required');
    if (entry.servers.get(port) !== dev) return previewStopResult('unavailable');
    if (this.portOwner(port)) return previewStopResult('port_held');
    if (answering) return previewStopResult('port_in_use');
    await this.run(runId, port);
    return previewStopResult('restarted');
  }

  /** Reuse only the approval attached to this exact owned process, including after a crash. */
  async stopPreview(runId: string, request: PreviewStopRequest, signal?: AbortSignal): Promise<PreviewStopResult> {
    const { port, restart } = request;
    const owner = this.portOwner(port);
    if (owner && owner.runId !== runId) return previewStopResult('port_held');
    const entry = this.entries.get(runId);
    const server = entry && this.registration(entry, port);
    if (this.stopAborted(entry, signal)) return previewStopResult('unavailable');
    if (!entry) return previewStopResult('approval_required');
    if (!server) return previewStopResult('not_registered');
    const dev = entry.servers.get(port);
    if (dev === 'adopted') return previewStopResult('adopted');
    const approval = entry.approvals.get(port);
    if (!owned(dev)) return previewStopResult('approval_required');
    const stopped = await this.stopServer(dev, 'user');
    if (this.stopAborted(entry, signal)) return previewStopResult('unavailable');
    if (!stopped) return previewStopResult('stop_failed');
    if (!restart) return previewStopResult('stopped');
    if (!this.approvalHolds(entry, port, approval)) return previewStopResult('approval_required');
    return this.restartAfterStop(runId, entry, port, dev, approval, signal);
  }

  private stopServer(dev: DevServerLike, reason: DevServerStopReason): Promise<boolean> {
    const pending = this.stopping.get(dev);
    if (pending) {
      // A stop under way keeps its longer grace unless the server hears of the shutdown.
      if (reason === 'shutdown') void dev.stop(reason);
      return pending;
    }
    const stop = dev.stop(reason).finally(() => { this.stopping.delete(dev); });
    this.stopping.set(dev, stop);
    return stop;
  }

  keepWaiting(runId: string, port: number): void {
    const dev = this.entries.get(runId)?.servers.get(port);
    if (live(dev)) dev.keepWaiting();
  }

  /** The socket closed. The last viewer leaving starts both idle timers. */
  detach(runId: string, viewer: Viewer): void {
    // Counted for every socket close, attached or not: an open still waiting for it then stops.
    this.opens.departed(viewer);
    const entry = this.entries.get(runId);
    if (!entry || entry.viewer !== viewer) return;
    entry.viewer = undefined;
    entry.session?.detach(viewer);
    clearIdle(entry);
    // A teardown owns every resource now: no idle timer arms while it runs.
    if (entry.released) return;
    // An agent still driving the browser keeps it, and the servers it drives, open.
    if (entry.agents.size > 0) return;
    entry.idleTimers.browser = setTimeout(() => this.closeBrowser(entry), PREVIEW_BROWSER_IDLE_MS);
    this.armServerIdle(entry);
  }

  /** Agent restarts without a viewer need a bound even after the previous idle timer fired. */
  private armServerIdle(entry: RunEntry): void {
    if (entry.viewer || entry.agents.size > 0 || entry.released || entry.idleTimers.server) return;
    entry.idleTimers.server = setTimeout(() => {
      entry.idleTimers.server = undefined;
      for (const server of entry.servers.values()) if (live(server)) void this.stopServer(server, 'idle');
    }, PREVIEW_SERVER_IDLE_MS);
  }

  /** Every message a connected pane sends, already validated against the contract. */
  async handle(ctx: RunContext, viewer: Viewer, msg: PreviewClientMessage): Promise<void> {
    if (msg.t === 'open') return this.open(ctx, viewer, msg.target, msg);
    const entry = this.entries.get(ctx.runId);
    if (!entry || entry.released || entry.viewer !== viewer) return;
    if (msg.t === 'resize') entry.viewerDpr = msg.dpr ?? 1;
    switch (msg.t) {
      case 'run': return this.run(ctx.runId, msg.port);
      case 'stop': await this.stop(ctx.runId, msg.port, 'user'); return;
      case 'keepWaiting': return this.keepWaiting(ctx.runId, msg.port);
      case 'retryBrowser': return this.retryBrowser(entry);
      case 'download': return this.startDownload(entry);
      case 'cancelDownload': this.downloads.cancel(); return;
      case 'ping': viewer.send({ t: 'pong', ts: msg.ts }); return;
      case 'quality':
        entry.quality = msg.quality;
        await entry.session?.refreshQuality().catch(() => {});
        return;
      default:
        // A refused URL or a CDP call on a page that just went away changes nothing for the pane.
        await entry.session?.handle(msg).catch(() => {});
    }
  }

  /** A new agent session's right to drive `runId`'s browser through the CDP proxy (hearsay-tools/cezarion#784): nothing starts until it connects. */
  grantAgent(runId: string, context: () => RunContext | undefined): AgentGrant {
    const token = randomBytes(32).toString('hex');
    const grant: GrantEntry = { runId, context, links: new Set() };
    this.grants.set(token, grant);
    return {
      token,
      revoke: () => {
        if (this.grants.get(token) !== grant) return;
        this.grants.delete(token);
        for (const link of [...grant.links]) link.close(1008, "The agent's session ended");
      },
    };
  }

  /** Whether `token` names a live grant: the proxy route refuses the upgrade before the handshake otherwise. */
  hasAgentGrant(token: string): boolean {
    return this.grants.has(token);
  }

  /**
   * An agent opened the proxy socket. Its connection is demand: the run's Chromium starts when none
   * runs, and no idle timer runs while it stays. A browser that failed stays failed until the
   * owner's Retry, so a page that crashes Chromium cannot loop through the agent either.
   */
  async connectAgent(token: string, client: AgentClient): Promise<AgentCdpLink | AgentRefusal> {
    const grant = this.grants.get(token);
    if (!grant) return { refused: "This preview address is no longer valid: the agent's session ended" };
    const ctx = grant.context();
    if (!ctx) return { refused: 'This task has no worktree, so it has no preview browser' };
    if (!this.admits(ctx)) return { refused: "This task's worktree is gone or being removed" };
    const entry = this.entries.get(ctx.runId)?.teardown ? undefined : this.entryFor(ctx);
    if (!entry) return { refused: 'The preview of this task was released' };
    if (entry.browserFailure) return { refused: this.failureRefusal(entry) ?? 'The preview browser failed; the owner can retry it from the preview pane' };
    clearIdle(entry);
    const session = await this.ensureSession(entry, 'agent');
    const browser = entry.browser;
    const stillValid = () => this.grants.get(token) === grant && this.entries.get(ctx.runId) === entry && !entry.released && entry.browser === browser && this.admits(ctx);
    if (!session || !browser || !stillValid()) {
      this.armIdleWithoutDemand(entry);
      return { refused: entry.browserFailure ? 'The preview browser could not start' : 'The preview browser is not available' };
    }
    let link: AgentCdpLink;
    try {
      link = await AgentCdpLink.open(browser.connection, client, {
        protectedTargetId: browser.pageTargetId,
        onClose: () => this.agentLeft(entry, grant, link),
        onTarget: targetId => void this.agentTargeted(entry, targetId).catch(() => undefined),
      });
    } catch (error) {
      this.armIdleWithoutDemand(entry);
      return { refused: error instanceof Error ? error.message : String(error) };
    }
    if (!stillValid()) {
      // Never registered, so its close found no agent to remove: the idle timers start here.
      link.close(1001, 'The preview browser closed');
      this.armIdleWithoutDemand(entry);
      return { refused: 'The preview browser is not available' };
    }
    grant.links.add(link);
    entry.agents.add(link);
    // The last agent may have left during this handshake and started the idle timers.
    clearIdle(entry);
    if (entry.agents.size === 1) recordAgentBrowser(entry.ctx, 'connected');
    return link;
  }

  /**
   * The run's worktree is going, or the run itself: stop its servers, close its browser, tell the
   * pane. The profile survives unless `deleteProfile` (run deletion), which removes the whole
   * `<dataDir>/preview/<runId>/`. `dataDir` covers a run this process never opened.
   */
  async release(runId: string, opts: { deleteProfile?: boolean; dataDir?: string; store?: RunContext['store'] } = {}): Promise<void> {
    const found = this.entries.get(runId);
    // Another project's or another store's run with the same id is not this release's.
    const scoped = opts.store ? found?.ctx.store === opts.store : opts.dataDir === undefined || found?.ctx.dataDir === opts.dataDir;
    const entry = found && scoped ? found : undefined;
    // The teardown, joined if a settlement started it, ends only once the browser and any launch exited.
    if (entry) await this.releaseEntry(entry, 'removed');
    const dataDir = opts.dataDir ?? entry?.ctx.dataDir;
    if (opts.deleteProfile && dataDir) await this.deleteProfileWhenFree(runId, dataDir);
  }

  /**
   * Delete the run's profile directory under `dataDir` once no entry uses it: any entry on that
   * same directory, whatever its store, that is still tearing down is waited for first; a live one
   * (a replacement store's) keeps its profile. The last check and the removal run in one
   * synchronous turn, so an open that claims the directory meanwhile always wins.
   */
  private async deleteProfileWhenFree(runId: string, dataDir: string): Promise<void> {
    const dir = resolve(runDataDir(dataDir, runId), 'preview', runId);
    for (;;) {
      const other = this.entries.get(runId);
      if (other && resolve(this.runDir(other.ctx)) === dir) {
        if (!other.teardown) return;
        await other.teardown.done;
        continue;
      }
      this.settledEnds.forget(dataDir, runId);
      try {
        // Chromium may still be flushing the profile as it exits.
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch { /* a profile we cannot delete is left behind, never a failed run deletion */ }
      return;
    }
  }

  /**
   * The task's execution settled (Review, Done, Failed or Cancelled with `settled: true`): close
   * its browser, disconnect its agents and stop only the dev servers Squawk started; adopted servers
   * are left running. Registrations and the profile stay, and the viewer is told once. A later
   * explicit open starts a fresh entry under the normal approval rules. Only the entry of this
   * project's data dir is touched; an unknown run is a no-op.
   */
  async settle(runId: string, dataDir: string, revision: number): Promise<void> {
    const entry = this.entries.get(runId);
    const mine = entry && entry.ctx.dataDir === dataDir ? entry : undefined;
    // A duplicate or stale end: it joins its own settlement still tearing down, and nothing else;
    // an entry opened since (an explicit reopen, a Continue) is not its.
    if (!this.settledEnds.admit(dataDir, runId, revision)) {
      if (mine?.teardown?.settledRevision === revision) await mine.teardown.done;
      return;
    }
    if (!mine || mine.execution > revision) return;
    const released = this.releaseEntry(mine, 'settled');
    mine.teardown!.settledRevision ??= revision;
    await released;
  }

  /**
   * A removal of `target.worktreePath` goes ahead: no open, launch, agent connection or server start
   * on that checkout until the returned end runs (after git removed it, or failed to). The run's
   * entry on that checkout is released first; an entry on another checkout is not this removal's.
   */
  async beginRemoval(target: PreviewRemovalTarget): Promise<() => void> {
    const end = this.removals.begin(target.worktreePath);
    const entry = this.entries.get(target.runId);
    if (entry && resolve(entry.ctx.worktreePath) === resolve(target.worktreePath)) await this.releaseEntry(entry, 'removed').catch(() => undefined);
    return end;
  }

  /**
   * A project's store closed or its context was disposed: the store is dead for Preview, and every
   * entry built from it is released (profiles stay). A replacement store of the same data dir is
   * another identity and keeps its own entries.
   */
  async releaseStore(store: RunContext['store']): Promise<void> {
    this.deadStores.add(store);
    await Promise.all([...this.entries.values()].filter(entry => entry.ctx.store === store).map(entry => this.releaseEntry(entry, 'removed')));
  }

  /**
   * Admission (the one rule every new piece of work passes, again after each await): the host is
   * open, the context's store is live, the run still exists there on the same checkout, and that
   * checkout exists with no removal going ahead on it. Anything unknown is refused.
   */
  admits(ctx: { readonly runId: string; readonly worktreePath: string; readonly store: RunLookup }): boolean {
    if (this.closed || this.deadStores.has(ctx.store)) return false;
    const run = ctx.store.getRun(ctx.runId);
    return !!run && run.worktreePath === ctx.worktreePath && !this.removals.has(ctx.worktreePath) && existsSync(ctx.worktreePath);
  }

  /** The task whose cezar-owned dev server holds `port`. Adopted ports belong to nobody. */
  portOwner(port: number): { runId: string; title: string } | undefined {
    for (const entry of this.entries.values()) {
      const server = entry.servers.get(port);
      if (live(server) || (owned(server) && this.stopping.has(server))) return { runId: entry.ctx.runId, title: entry.ctx.title };
    }
    return undefined;
  }

  /** Whether this host runs the dev server `<runId>/<port>.pid.json` records: the sweep spares it. */
  ownsServer(runId: string, port: number): boolean {
    return live(this.entries.get(runId)?.servers.get(port));
  }

  /** Whether an agent is connected to the run's browser now: its crash marker is this process's. */
  hasAgents(runId: string): boolean {
    return (this.entries.get(runId)?.agents.size ?? 0) > 0;
  }

  /** Whether this host runs the run's Chromium (`<runId>/chromium.pid.json`): the sweep spares it. */
  ownsBrowser(runId: string): boolean {
    const entry = this.entries.get(runId);
    return entry !== undefined && (entry.browser !== undefined || entry.launching !== undefined);
  }

  probe(port: number): Promise<boolean> {
    return this.deps.probe(port);
  }

  /** Squawk shuts down: every run is released and every pane closed. */
  async close(): Promise<void> {
    this.closed = true;
    this.downloads.cancel();
    this.shutdown.abort();
    await Promise.all([...this.entries.values()].map(entry => this.releaseEntry(entry, 'shutdown')));
  }

  private agentLeft(entry: RunEntry, grant: GrantEntry, link: AgentCdpLink): void {
    grant.links.delete(link);
    if (!entry.agents.delete(link)) return;
    if (entry.agents.size > 0) return;
    // `preview.agent-browser`, on the first connection and the last close only.
    recordAgentBrowser(entry.ctx, 'disconnected');
    this.armIdleWithoutDemand(entry);
  }

  /** The last viewer or agent left: the idle timers start, as `detach` starts them for a pane. */
  private armIdleWithoutDemand(entry: RunEntry): void {
    if (entry.viewer || entry.agents.size > 0 || entry.released) return;
    if (!entry.idleTimers.browser && (entry.browser || entry.launching)) {
      entry.idleTimers.browser = setTimeout(() => this.closeBrowser(entry), PREVIEW_BROWSER_IDLE_MS);
    }
    this.armServerIdle(entry);
  }

  private closeAgents(entry: RunEntry, code: number, reason: string): void {
    // Each close calls agentLeft, which records `disconnected` once the set is empty.
    for (const link of [...entry.agents]) link.close(code, reason);
  }


  /**
   * A stored failure with a pane open, which may show it or not (a server needing approval hides it):
   * opening a URL shows it with Retry. Fits the 123-byte WebSocket close reason.
   */
  private failureRefusal(entry: RunEntry): string | undefined {
    return entry.viewer ? 'Preview browser failed. Ask the owner to open a URL in Preview, then choose Retry.' : undefined;
  }

  /** The pane asked for the agent's page: shown as it is, never navigated. */
  private async showAgentPage(entry: RunEntry): Promise<void> {
    if (entry.browserFailure) return this.tell(entry, entry.browserFailure);
    if (entry.agents.size === 0 || !entry.browser) return this.tell(entry, { t: 'state', stage: 'agent-idle' });
    entry.followAgent = true;
    entry.adopted = false;
    await this.followAgentPage(entry);
  }

  private leaveAgentPage(entry: RunEntry): void {
    entry.followAgent = false;
    this.dropFollowed(entry);
  }

  /** An agent's command made `targetId` its own: the pane follows it when that is a page. */
  private async agentTargeted(entry: RunEntry, targetId: string): Promise<void> {
    const browser = entry.browser;
    if (!browser) return;
    const reply = await browser.connection.call('Target.getTargetInfo', { targetId }, undefined, 15_000);
    const type = (reply.result as { targetInfo?: { type?: unknown } } | undefined)?.targetInfo?.type;
    if (type !== 'page' || entry.browser !== browser) return;
    entry.agentTarget = targetId;
    if (entry.followAgent) await this.followAgentPage(entry);
  }

  /** Streams the agent's page: the home session Squawk has, or a session of Squawk's own on another page, dropped when the agent closes it. */
  private async followAgentPage(entry: RunEntry): Promise<void> {
    const browser = entry.browser;
    const target = entry.agentTarget;
    if (!browser || !entry.followAgent) return;
    if (!target || target === browser.pageTargetId) return this.showHome(entry);
    if (entry.followed?.targetId === target) return streamFrom(entry, entry.followed.session);
    const opened = await openPageSession(entry, browser, target);
    if (!opened) return this.agentPageGone(entry, browser, target);
    const { session, sessionId } = opened;
    if (entry.browser !== browser || entry.agentTarget !== target || !entry.followAgent || entry.released || entry.followed?.targetId === target) {
      session.close();
      return;
    }
    this.dropFollowed(entry);
    const off = browser.connection.onEvent(msg => {
      const detached = (msg.params as { sessionId?: unknown } | undefined)?.sessionId;
      if (msg.method === 'Target.detachedFromTarget' && msg.sessionId === undefined && detached === sessionId) this.followedGone(entry, session);
    });
    entry.followed = { targetId: target, session, off };
    streamFrom(entry, session);
  }

  /** The pane shows Squawk's own page. It cleared its stage for this open, so an unchanged stream restarts to announce itself. */
  private showHome(entry: RunEntry): void {
    const shown = entry.session === entry.home;
    this.dropFollowed(entry);
    if (!entry.home) return;
    streamFrom(entry, entry.home);
    if (shown && entry.viewer) entry.home.attach(entry.viewer, entry.viewerDpr);
  }

  /** The agent's page closed while the pane looked elsewhere: Squawk's own page stands in for it. */
  private agentPageGone(entry: RunEntry, browser: BrowserHandle, target: string): void {
    if (entry.agentTarget === target) entry.agentTarget = undefined;
    if (entry.browser === browser && entry.followAgent && !entry.released) this.showHome(entry);
  }

  /** The agent closed the page the pane followed: the pane shows Squawk's own page again. */
  private followedGone(entry: RunEntry, session: PreviewSession): void {
    if (entry.followed?.session !== session) return;
    if (entry.agentTarget === entry.followed.targetId) entry.agentTarget = undefined;
    this.dropFollowed(entry);
  }

  private dropFollowed(entry: RunEntry): void {
    const followed = entry.followed;
    entry.followed = undefined;
    if (!followed) return;
    followed.off();
    if (entry.session === followed.session && entry.home) streamFrom(entry, entry.home);
    followed.session.close();
  }

  /**
   * The run's live entry for this context, or a fresh one. Undefined when the host is closed, the
   * entry is tearing down, or the live entry belongs to another store, data dir or checkout: an old
   * context never acts on its replacement, and the entry keeps the context it was opened with.
   */
  private entryFor(ctx: RunContext): RunEntry | undefined {
    if (!this.admits(ctx)) return undefined;
    const existing = this.entries.get(ctx.runId);
    if (existing) {
      const same = existing.ctx.store === ctx.store && existing.ctx.dataDir === ctx.dataDir && existing.ctx.worktreePath === ctx.worktreePath;
      return same && !existing.teardown ? existing : undefined;
    }
    const entry: RunEntry = { ctx, execution: executionRevision(ctx.store.getRun(ctx.runId)), servers: new Map(), startedAt: new Map(), approvals: new Map(), browserGen: 0, targetGen: 0, quality: 'normal', adopted: false, idleTimers: {}, released: false, agents: new Set(), followAgent: false, exits: new Set() };
    this.entries.set(ctx.runId, entry);
    return entry;
  }

  /** One viewer per run: a second one takes over, and the first is told by whom. */
  private claim(entry: RunEntry, viewer: Viewer): void {
    clearIdle(entry);
    const previous = entry.viewer;
    if (previous === viewer) {
      void entry.session?.refreshPixelRatio(entry.viewerDpr).catch(() => {});
      return;
    }
    if (previous) {
      entry.session?.detach(previous);
      previous.send({ t: 'replaced', by: viewer.userAgent });
      previous.close(4001, 'replaced');
    }
    entry.viewer = viewer;
    entry.session?.attach(viewer, entry.viewerDpr);
  }

  /** Tells the pane `port-held` when another task's cezar-owned server holds `server.port`. */
  private heldByOther(entry: RunEntry, server: PreviewServer): boolean {
    const owner = this.portOwner(server.port);
    if (!owner) return false;
    if (entry.servers.get(server.port) === 'adopted') entry.servers.delete(server.port);
    this.tell(entry, { t: 'state', stage: 'port-held', server, ownerTitle: owner.title });
    return true;
  }

  private registration(entry: RunEntry, port: number): PreviewServer | undefined {
    return entry.ctx.store.getRun(entry.ctx.runId)?.previewServers?.find(server => server.port === port);
  }

  private runDir(ctx: RunContext): string {
    return join(runDataDir(ctx.dataDir, ctx.runId), 'preview', ctx.runId);
  }

  private onServerState(entry: RunEntry, port: number, dev: DevServerLike, state: DevServerState): void {
    if (entry.servers.get(port) !== dev) return;
    recordState(entry, port, state, dev);
    if (entry.port !== port || entry.released) return;
    const server = this.registration(entry, port);
    // Chromium starts for a pane that is open, never for nobody.
    if (state === 'up') {
      // A (re)started server: load the page again, at the one the owner was last on (5.9).
      if (server && entry.viewer) void this.showServer(entry, server, false, false);
    } else {
      this.report(entry, port, dev);
    }
  }

  /** The pane's view of a cezar-owned server that is not streaming. */
  private report(entry: RunEntry, port: number, dev: DevServerLike): void {
    const server = this.registration(entry, port);
    if (!server || entry.port !== port) return;
    const logTail = () => dev.logTail().join('\n');
    switch (dev.state) {
      case 'starting':
        return this.tell(entry, { t: 'state', stage: 'server-starting', server, attempt: dev.attempts, startedAt: entry.startedAt.get(port) ?? new Date().toISOString(), logTail: dev.logTail() });
      case 'stalled':
        return this.tell(entry, { t: 'state', stage: 'server-stalled', server, logTail: logTail() });
      case 'exited':
        return this.tell(entry, { t: 'state', stage: 'server-exited', server, exitCode: dev.exitCode ?? null, logTail: logTail() });
      case 'stopped':
        return this.tell(entry, {
          t: 'state',
          stage: 'server-stopped',
          server,
          reason: dev.stopReason === 'idle' ? 'idle' : 'user',
          lastUrl: entry.session?.url ?? entry.lastUrl ?? serverUrl(server),
        });
      case 'up':
        if (entry.viewer) void this.showServer(entry, server, false, true);
        return;
    }
  }

  /**
   * Streams a registered server. With `resume`, a live page already on that server is kept as it
   * is: a reconnect, a takeover or a reopen inside the browser idle window must not throw the owner
   * back to the root and lose their form state. Re-attaching restarts the screencast, so the first
   * frame still announces `streaming`.
   */
  private async showServer(entry: RunEntry, server: PreviewServer, adopted: boolean, resume: boolean): Promise<void> {
    const url = serverPage(entry, server);
    const { session, viewer } = entry;
    if (resume && session?.url && viewer && !entry.browserFailure && sameOrigin(session.url, url)) {
      entry.adopted = adopted;
      entry.lastUrl = session.url;
      session.attach(viewer, entry.viewerDpr);
      return;
    }
    return this.show(entry, url, adopted);
  }

  /** Browser, then page, then the first frame (which the session announces as `streaming`). */
  private async show(entry: RunEntry, url: string, adopted: boolean): Promise<void> {
    // While Chromium is down, the URL it last showed is the one Retry reopens.
    if (entry.browserFailure) return this.tell(entry, entry.browserFailure);
    entry.lastUrl = url;
    entry.adopted = adopted;
    const generation = ++entry.targetGen;
    const session = await this.ensureSession(entry);
    if (!session || entry.targetGen !== generation) return;
    this.tell(entry, { t: 'state', stage: 'loading', step: 'page' });
    await session.navigate(url).catch(() => {});
    this.tell(entry, { t: 'state', stage: 'loading', step: 'frame' });
  }

  private ensureSession(entry: RunEntry, by: 'pane' | 'agent' = 'pane'): Promise<PreviewSession | undefined> {
    if (entry.released) return Promise.resolve(undefined);
    if (!this.admits(entry.ctx)) {
      if (by === 'agent') return Promise.resolve(undefined);
      // A pane target asking after the checkout went hears that now, and the launch in flight no longer
      // answers any pane target: a later admitted request joins it again.
      entry.launchFor = undefined;
      this.tell(entry, { t: 'state', stage: 'worktree-removed' });
      return Promise.resolve(undefined);
    }
    if (entry.session) return Promise.resolve(entry.session);
    if (entry.browserFailure) {
      this.tell(entry, entry.browserFailure);
      return Promise.resolve(undefined);
    }
    // The pane's target that asks, or that hears a new launch's `loading`, waits on it and hears how it
    // ends; an agent joining a launch only needs the browser.
    if (by === 'pane' || !entry.launching) entry.launchFor = entry.targetGen;
    if (by === 'agent') entry.agentAwaitsLaunch = true;
    entry.launching ??= this.launch(entry).finally(() => {
      entry.launching = entry.agentAwaitsLaunch = undefined;
    });
    return entry.launching;
  }

  private async launch(entry: RunEntry): Promise<PreviewSession | undefined> {
    const generation = entry.browserGen;
    this.tell(entry, { t: 'state', stage: 'loading', step: 'browser' });
    if (entry.exits.size > 0) {
      // An earlier browser of this run still exiting holds the profile: the next one waits for it.
      // The demand is checked again after the wait: an idle close bumps the generation.
      await Promise.allSettled([...entry.exits]);
      if (this.launchEnded(entry, generation)) return undefined;
    }
    let browser: BrowserHandle;
    try {
      browser = await this.deps.launchBrowser(join(this.runDir(entry.ctx), 'profile'), this.shutdown.signal);
    } catch (error) {
      if (!this.launchEnded(entry, generation)) this.launchFailed(entry, error);
      return undefined;
    }
    let session: PreviewSession;
    try {
      session = await PreviewSession.create(browser.cdp, {
        onFirstFrame: viewer => viewer.send({ t: 'state', stage: 'streaming', adopted: entry.adopted }),
        quality: () => entry.quality,
      });
    } catch (error) {
      this.closeHandle(entry, browser);
      if (!this.launchEnded(entry, generation)) this.launchFailed(entry, error);
      return undefined;
    }
    if (this.launchEnded(entry, generation)) {
      session.close();
      const exited = this.closeHandle(entry, browser);
      // A release waiting on this launch deletes the profile next: the browser must be gone first.
      if (entry.released) await exited;
      return undefined;
    }
    entry.browser = browser;
    entry.session = entry.home = session;
    if (entry.viewer) session.attach(entry.viewer, entry.viewerDpr);
    void browser.exited.then(exit => this.browserExited(entry, browser, exit));
    return session;
  }

  /**
   * After a launch's await: a release or a browser close ends it in silence (the teardown speaks).
   * A checkout lost with neither ends it too; a pane target waiting on it hears that once.
   */
  private launchEnded(entry: RunEntry, generation: number): boolean {
    if (entry.released || entry.browserGen !== generation) return true;
    if (this.admits(entry.ctx)) return false;
    if (entry.launchFor === entry.targetGen) this.tell(entry, { t: 'state', stage: 'worktree-removed' });
    return true;
  }

  /** A failure stays for a pane target or an agent waiting on the launch; only that pane target hears it. */
  private launchFailed(entry: RunEntry, error: unknown): void {
    const paneWaits = entry.launchFor === entry.targetGen;
    if (!paneWaits && !entry.agentAwaitsLaunch) return;
    // `not-installed`: the binary vanished between resolution and spawn. Same pane as none at all.
    if (error instanceof ChromiumMissingError || (error instanceof ChromiumError && error.kind === 'not-installed')) {
      if (paneWaits) this.tell(entry, chromiumMissingState(this.deps.platform, this.deps.arch, this.deps.osRelease));
      return;
    }
    entry.browserFailure = launchFailureState(error, serverUp(entry));
    if (paneWaits) this.tell(entry, entry.browserFailure);
  }

  /** Chromium died under us: say so with the server's state, and wait for the owner's Retry. */
  private browserExited(entry: RunEntry, browser: BrowserHandle, exit: BrowserExit): void {
    if (entry.browser !== browser) return;
    entry.lastUrl = entry.session?.url ?? entry.lastUrl;
    forgetPages(entry);
    entry.session = entry.browser = undefined;
    this.closeAgents(entry, 1011, 'The preview browser exited');
    entry.browserFailure = browserExitState(exit, serverUp(entry));
    this.tell(entry, entry.browserFailure);
  }

  private async retryBrowser(entry: RunEntry): Promise<void> {
    entry.browserFailure = undefined;
    if (entry.lastUrl) return this.show(entry, entry.lastUrl, entry.adopted);
    await this.ensureSession(entry);
  }

  /**
   * The download is shared; what follows it is the requesting viewer's alone, for the target it
   * asked on. A viewer that left, a newer target or a checkout that went gets no progress, no
   * result and no browser; other watchers carry on.
   */
  private async startDownload(entry: RunEntry): Promise<void> {
    // Refused before any progress or shared download: a checkout that went has nothing to download for.
    if (!this.admits(entry.ctx)) return this.tell(entry, { t: 'state', stage: 'worktree-removed' });
    const demand: DownloadDemand = { viewer: entry.viewer, generation: entry.targetGen };
    this.tell(entry, { t: 'state', stage: 'downloading', received: 0, total: 0 });
    const outcome = await this.downloads.join(entry, demand);
    // Only this pane's latest request on its current target acts on the result.
    if (!outcome.latest || !this.ownsDemand(entry, demand)) return;
    if (!this.admits(entry.ctx)) return this.tell(entry, { t: 'state', stage: 'worktree-removed' });
    if (!outcome.ok) {
      const { error } = outcome;
      return this.tell(entry, outcome.aborted
        ? chromiumMissingState(this.deps.platform, this.deps.arch, this.deps.osRelease)
        : { t: 'state', stage: 'download-failed', error: error instanceof Error ? error.message : String(error), installCommand: installCommand(this.deps.platform, this.deps.osRelease()) });
    }
    if (entry.lastUrl) await this.show(entry, entry.lastUrl, entry.adopted);
    else await this.ensureSession(entry);
  }

  /** The viewer that asked is still the entry's, on the same target, and the run is still admitted. */
  private stillWanted(entry: RunEntry, demand: DownloadDemand): boolean {
    return this.ownsDemand(entry, demand) && this.admits(entry.ctx);
  }

  private ownsDemand(entry: RunEntry, demand: DownloadDemand): boolean {
    return !entry.released && demand.viewer !== undefined && entry.viewer === demand.viewer && entry.targetGen === demand.generation;
  }

  private closeBrowser(entry: RunEntry): BrowserHandle | undefined {
    const { browser, session } = entry;
    entry.browserGen += 1;
    // The page the owner was on outlives the browser: 5.9 shows it, and Start again reopens it.
    entry.lastUrl = session?.url ?? entry.lastUrl;
    const followed = entry.followed?.session;
    forgetPages(entry);
    entry.browser = entry.session = undefined;
    this.closeAgents(entry, 1001, 'The preview browser closed');
    followed?.close();
    session?.close();
    if (browser) this.closeHandle(entry, browser);
    return browser;
  }

  /** Close a browser and track its exit (bounded) until it is gone: a teardown waits for each one. */
  private closeHandle(entry: RunEntry, browser: BrowserHandle): Promise<void> {
    browser.close();
    const exited = waitForExit(browser);
    entry.exits.add(exited);
    void exited.finally(() => entry.exits.delete(exited));
    return exited;
  }

  /**
   * Fence the entry before any await, then stop what it owns. Every later end joins this teardown:
   * the viewer hears once, with the strongest reason that joined, and no stop is signalled twice,
   * except by a shutdown, which cannot wait out the grace of a stop under way.
   * One failed stop never skips the others. The port stays owned until its stop completes.
   */
  private releaseEntry(entry: RunEntry, reason: TeardownReason): Promise<Teardown> {
    const existing = entry.teardown;
    const stopServers = () => [...entry.servers.values()].filter(owned).map(server => this.stopServer(server, reason === 'shutdown' ? 'shutdown' : 'release'));
    if (existing) {
      if (reason === 'shutdown') stopServers();
      if (TEARDOWN_RANK[reason] > TEARDOWN_RANK[existing.reason]) existing.reason = reason;
      return existing.done.then(() => existing);
    }
    entry.released = true;
    clearIdle(entry);
    this.downloads.forget(entry);
    // A launch in flight has no browser on the entry yet; it sees `released` and closes its own.
    const launching = entry.launching;
    // closeBrowser closes the agents' sockets; their `disconnected` is recorded before the run goes.
    this.closeBrowser(entry);
    const stops = stopServers();
    // The entry stays until every browser it ever closed (idle, failed or late launches included)
    // and any launch in flight exited, so a later deletion, shutdown or explicit reopen joins it and
    // never reuses the profile early. Exits are read after the launch settled: it may add one.
    const done = Promise.allSettled([...stops, launching?.catch(() => undefined)])
      .then(() => Promise.allSettled([...entry.exits]))
      .then(() => {
      if (this.entries.get(entry.ctx.runId) === entry) this.entries.delete(entry.ctx.runId);
      const viewer = entry.viewer;
      entry.viewer = undefined;
      if (!viewer) return;
      if (teardown.reason === 'shutdown') viewer.close(1001, `Squawk is shutting down`);
      else viewer.send({ t: 'state', stage: teardown.reason === 'settled' ? 'settled' : 'worktree-removed' });
    });
    const teardown: Teardown = { reason, done };
    entry.teardown = teardown;
    return done.then(() => teardown);
  }

  private tell(entry: RunEntry, msg: PreviewServerMessage): void {
    if (!entry.released) entry.viewer?.send(msg);
  }
}
