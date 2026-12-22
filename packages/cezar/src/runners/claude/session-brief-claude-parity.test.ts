import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { vi } from 'vitest';
import '../../features/pull-requests/boot.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { onlyRunners, useRunners } from '../../core/runners-under-test.testkit.ts';
import { describeSessionBrief } from '../../workflows/session-brief-cells.testkit.ts';
import { FixtureAdapter } from '../fixture/fixture-adapter.testkit.ts';
import { fixtureRunner } from '../fixture/definition.testkit.ts';
import { ClaudeCliRunner } from './claude-cli-runner.ts';
import { claudeRunner } from './definition.ts';

// The fixture runner is the other runner of a task that changes its runner.
useRunners(onlyRunners([[claudeRunner, () => new ClaudeCliRunner()], [fixtureRunner, () => new FixtureAdapter()]]));
sealTestRunners();

describeSessionBrief('claude', root => {
  const bin = join(root, 'claude-without-session');
  writeFileSync(bin, '#!/bin/sh\necho "No conversation found with session ID" >&2\nexit 1\n');
  chmodSync(bin, 0o755);
  vi.stubEnv('HSQ_CLAUDE_BIN', bin);
});
