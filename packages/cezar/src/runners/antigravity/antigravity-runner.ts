import { type AgentRunner, productEnv } from '@hearsay-tools/squawk/plugin';
import { AcpRunner, type AcpRunnerOptions } from '@hearsay-tools/squawk/plugin/acp';
import { AntigravitySession } from './antigravity-session.ts';
import { ANTIGRAVITY_FACTS } from './facts.ts';
import { ANTIGRAVITY_MOCK } from './mock.ts';
import { ANTIGRAVITY_SPEC_SUPPORT } from './spec-support.ts';

export class AntigravityRunner extends AcpRunner implements AgentRunner {
  constructor(options?: AcpRunnerOptions) {
    // No bin: the session leases the managed install, else finds the CLI on PATH.
    super({ backend: 'antigravity', facts: ANTIGRAVITY_FACTS, specSupport: ANTIGRAVITY_SPEC_SUPPORT, mock: ANTIGRAVITY_MOCK,
      envBin: () => productEnv('ANTIGRAVITY_BIN'), Session: AntigravitySession }, options);
  }
}
