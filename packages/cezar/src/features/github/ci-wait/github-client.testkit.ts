import { CI_WATCH_INTERVAL_SECONDS, GithubCiClient, type CiCommandResult } from './github.ts';
import type { CiPrIdentity } from '@open-mercato/cezar-contract';
import type { GithubRequestGate } from '../../../core/github-request-gate.ts';

export type ScriptedGithubCiOptions = {
  /** Answers each gh call. Without it, every gh call throws and nothing spawns. */
  reply?: (args: string[], signal: AbortSignal) => CiCommandResult | Promise<CiCommandResult>;
  gate?: GithubRequestGate;
  env?: NodeJS.ProcessEnv;
};

/**
 * The single extension seam for `GithubCiClient` test doubles (hearsay-tools/squawk#5536). A test double
 * overrides client methods, or passes `reply` to answer the wire. A read or checks watch it did not script
 * fails with `unscripted gh call` instead of spawning a real `gh`. `cez/github-ci-client-test-double` reports any other
 * class that extends `GithubCiClient`.
 */
export class ScriptedGithubCiClient extends GithubCiClient {
  private readonly reply: ScriptedGithubCiOptions['reply'];
  constructor(options: ScriptedGithubCiOptions = {}) {
    super({ ...(options.gate ? { gate: options.gate } : {}), ...(options.env ? { env: options.env } : {}) });
    this.reply = options.reply;
  }
  protected override async runCommand(args: string[], signal: AbortSignal): Promise<CiCommandResult> {
    if (!this.reply) throw new Error('unscripted gh call: ' + args.join(' '));
    return this.reply(args, signal);
  }
  /** The base `watch` spawns `gh pr checks --watch` itself, past `runCommand`; here it goes through `reply` too. */
  override async watch(pr: CiPrIdentity, signal: AbortSignal): Promise<void> {
    const args = ['pr', 'checks', String(pr.prNumber), '--repo', `github.com/${pr.repository}`, '--watch', '--interval', String(CI_WATCH_INTERVAL_SECONDS)];
    const result = await this.runCommand(args, signal);
    if (![0, 1, 8].includes(result.code)) throw new Error(`scripted gh watch exited ${result.code}`);
  }
}
