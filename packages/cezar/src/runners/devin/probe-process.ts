import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { productEnv } from '@hearsay-tools/squawk/plugin';
import { buildChildEnv, spawnSessionLeader, signalSession, boundOutputDrainAfterExit, nativeMockPath } from '@hearsay-tools/squawk/plugin/runtime';
import { AcpSession } from '@hearsay-tools/squawk/plugin/acp';
import { devinLaunchArgs } from './launch-args.ts';
import { DEVIN_MOCK } from './mock.ts';

/** Bounded one-shot Devin ACP child for model catalog discovery. */
export class DevinProbe {
  readonly acp: AcpSession;
  private readonly child;
  private readonly exited: Promise<void>;
  private readonly temp: string;
  private readonly timer: NodeJS.Timeout;
  configOptions: unknown;
  private closed = false;

  constructor(bin: string | undefined, extraEnv: Record<string, string> | undefined, timeoutMs = 15_000) {
    this.temp = mkdtempSync(join(tmpdir(), 'squawk-devin-probe-'));
    const env = buildChildEnv({ backend: 'devin', extraEnv });
    env.TMPDIR = this.temp;
    const executable = bin || productEnv('DEVIN_BIN') || (productEnv('DRY_RUN') === '1' ? nativeMockPath(DEVIN_MOCK) : 'devin');
    this.child = spawnSessionLeader(executable, devinLaunchArgs(), { cwd: this.temp, env });
    boundOutputDrainAfterExit(this.child);
    this.child.stderr.resume();
    this.exited = new Promise(resolve => this.child.once('close', () => resolve()));
    this.acp = new AcpSession({ input: this.child.stdin, output: this.child.stdout }, {
      backend: 'devin',
      clientInfo: { name: 'squawk', version: '0' },
      hooks: { normalizeOptions: options => { this.configOptions = options; } },
    });
    this.child.on('error', error => this.acp.transport.close(error));
    this.timer = setTimeout(() => { void this.close(); }, timeoutMs);
    this.timer.unref?.();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.acp.close();
    this.child.stdin.end();
    if (this.child.exitCode === null && this.child.signalCode === null) signalSession(this.child, 'SIGTERM');
    await Promise.race([this.exited, new Promise(resolve => setTimeout(resolve, 2_000))]);
    if (this.child.exitCode === null && this.child.signalCode === null) signalSession(this.child, 'SIGKILL');
    await rm(this.temp, { recursive: true, force: true });
  }
}
