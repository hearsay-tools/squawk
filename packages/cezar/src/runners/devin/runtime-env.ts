import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentRunSpec } from '@hearsay-tools/squawk/plugin';
import { buildChildEnv } from '@hearsay-tools/squawk/plugin/runtime';

export function devinEnv(spec: Pick<AgentRunSpec, 'env'>): { env: NodeJS.ProcessEnv; temp: string } {
  const env = buildChildEnv({ backend: 'devin', extraEnv: spec.env });
  const temp = mkdtempSync(join(tmpdir(), 'squawk-devin-'));
  env.TMPDIR = temp;
  return { env, temp };
}
