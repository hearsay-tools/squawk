import { randomUUID } from 'node:crypto';
import type { PluginOperation, PluginOperationRequest, PluginsInstalledResponse } from '@open-mercato/cezar-contract/plugin-management';
import type { Home } from '../../home/home.ts';
import type { PluginFailureReason, PluginLoadReport } from '../../plugin/loader.ts';
import { readPluginsManifest, type PluginsManifestRead } from '../../plugin/trust-store.ts';
import { runPluginCommand } from './child-process.ts';
import { commandArguments, commandTimeout, readOutcome } from './command.ts';
import { installedAnswer, operationAnswer, type StoredOperation, type View } from './disclosure.ts';
import { cockpitUpdates, installedPlugins } from './installed-state.ts';
import { OfficialProof } from './official-proof.ts';

export interface PluginManagementOptions {
  readonly home: Pick<Home, 'layout' | 'pluginsManifest' | 'installedPlugins'>;
  /** What this server loaded and skipped. */
  readonly loadReport: () => PluginLoadReport;
  /** The fixed text of each skip reason. */
  readonly failureText: Readonly<Record<PluginFailureReason, string>>;
  readonly proof?: Pick<OfficialProof, 'check' | 'close'> | undefined;
  readonly run?: typeof runPluginCommand | undefined;
}

export type StartAnswer = { readonly ok: true; readonly operation: PluginOperation } | { readonly ok: false; readonly error: string };

/**
 * The installed plugins of the server and the one operation that changes them (spec
 * 2026-12-25-plugin-marketplace § Child process, ADR 0092 § 3). The operation lives in memory:
 * `plugins.json` is the truth about a change. A new object starts nothing. Create it after the
 * plugins loaded: a later trust record needs a restart.
 */
export class PluginManagement {
  private readonly options: PluginManagementOptions;
  private readonly proof: Pick<OfficialProof, 'check' | 'close'>;
  private readonly run: typeof runPluginCommand;
  private readonly loadedAt = Date.now();
  private readonly stopping = new AbortController();
  private operation: StoredOperation | null = null;
  private ended: Promise<void> = Promise.resolve();

  constructor(options: PluginManagementOptions) {
    this.options = options;
    this.proof = options.proof ?? new OfficialProof();
    this.run = options.run ?? runPluginCommand;
  }

  installed(view: View): PluginsInstalledResponse {
    const { home, loadReport, failureText } = this.options;
    const manifest = this.manifest();
    return installedAnswer(installedPlugins({ home, report: loadReport(), manifest, loadedAt: this.loadedAt }), manifest, failureText, view);
  }

  /** The running or last operation. */
  current(view: View): PluginOperation | null {
    return this.operation && operationAnswer(this.operation, view);
  }

  /** Start `request`, or say why not in a text for the page. The operation counts as running before this returns. */
  start(request: PluginOperationRequest, view: View): StartAnswer {
    const error = this.refusal(request);
    if (error !== undefined) return { ok: false, error };
    const operation = { state: 'running', id: randomUUID(), request, startedAt: new Date().toISOString() } as const;
    this.operation = operation;
    this.ended = this.finish(operation);
    return { ok: true, operation: operationAnswer(operation, view) };
  }

  /** Refuse later operations and stop the running one. It resolves once no process of it runs, and never rejects. */
  close(): Promise<void> {
    this.stopping.abort();
    this.proof.close();
    return this.ended;
  }

  private refusal(request: PluginOperationRequest): string | undefined {
    if (this.stopping.signal.aborted) return 'Squawk is stopping. Try again after the restart.';
    if (this.operation?.state === 'running') return 'Another plugin operation runs. Wait until it ends.';
    if (request.action !== 'review-update' && request.action !== 'update') return undefined;
    const manifest = this.manifest();
    const entry = manifest.kind === 'ok' && Object.hasOwn(manifest.manifest.plugins, request.id) ? manifest.manifest.plugins[request.id] : undefined;
    return entry === undefined || cockpitUpdates(entry.source) ? undefined
      : `The cockpit updates only plugins from npm and https://github.com. Run \`hsq plugins update ${request.id}\` on the host.`;
  }

  private async finish(operation: Extract<StoredOperation, { state: 'running' }>): Promise<void> {
    const end = await this.outcome(operation.request).catch(() => ({ state: 'failed' as const, failure: { code: 'failed' as const } }));
    this.operation = this.stopping.signal.aborted ? null : { ...operation, ...end, endedAt: new Date().toISOString() };
  }

  private async outcome(request: PluginOperationRequest) {
    const outcome = readOutcome(request, await this.run(commandArguments(request), commandTimeout(request), this.stopping.signal));
    if (!outcome.ok) return { state: 'failed' as const, failure: outcome.failure };
    const { result } = outcome;
    return { state: 'succeeded' as const, result: result.kind === 'review' ? { ...result, proof: await this.proof.check(result.inspection) } : result };
  }

  /** The legacy home layout has no installed plugins, and its path is another file. */
  private manifest(): PluginsManifestRead {
    return this.options.home.layout === 'legacy' ? { kind: 'absent' } : readPluginsManifest(this.options.home);
  }
}
