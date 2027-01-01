import { BUILT_IN_RUNNER_IDS } from './built-in-runner-ids.testkit.ts';
import './register-all-runners.testkit.ts';
import { runnerGolden } from './runner-golden.testkit.ts';
import { FIXTURE_BIN_ENV } from '../runners/fixture/data.testkit.ts';
import { configuredFixtureRunner } from '../runners/fixture/definition.testkit.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSafeSessionId, resumeCommand, terminalExecutable } from './runner-cli.ts';
import { runnerDefinition } from './runner-registry.ts';
import { sessionId, unsafeSessionIds } from '../../test/fixtures/resume-commands.ts';

// The golden take-over command of every runner is in its own folder (`runner-golden.testkit.ts`).

describe('resume commands — shared golden parity across BUILT_IN_RUNNER_IDS', () => {
  it.each(BUILT_IN_RUNNER_IDS)('matches the golden take-over command for %s', (runner) => {
    expect(resumeCommand(runner, sessionId)).toBe(runnerGolden(runner, 'resumeCommand'));
  });

  it.each(BUILT_IN_RUNNER_IDS)('rejects unsafe session ids for %s', (runner) => {
    for (const id of unsafeSessionIds) {
      expect(resumeCommand(runner, id)).toBeNull();
    }
  });
});

/**
 * Terminal take-over (open-mercato/cezar#431): `resumeCommand`'s session id is the only variable
 * spliced into the command string that openInTerminal hands to bash (darwin),
 * a temp bash script (linux) or `cmd /K` (win32). Because cmd.exe has no
 * concept of `'`-quoting, the id is VALIDATED rather than quoted: recognised
 * ids go through verbatim (correct in every shell), anything else fails closed.
 */
describe('resumeCommand — session id validation', () => {
  it('never emits a quote character — a POSIX quote would reach cmd.exe literally on win32', () => {
    const cmd = resumeCommand('claude', 'ses_01ABC.def-42');
    expect(cmd).toBe('claude --resume ses_01ABC.def-42');
    expect(cmd).not.toContain("'");
    expect(cmd).not.toContain('"');
  });

  it('refuses a hostile-shaped id rather than escaping it', () => {
    expect(resumeCommand('claude', '$(touch /tmp/pwn); rm -rf ~ #')).toBeNull();
    expect(resumeCommand('claude', "a'b")).toBeNull();
    expect(resumeCommand('codex', 'a && calc.exe')).toBeNull();
    expect(resumeCommand('opencode', 'a`id`')).toBeNull();
    expect(resumeCommand('claude', 'a b')).toBeNull();
    expect(resumeCommand('claude', '')).toBeNull();
  });

  it('bounds the id length', () => {
    expect(isSafeSessionId('a'.repeat(200))).toBe(true);
    expect(isSafeSessionId('a'.repeat(201))).toBe(false);
  });

  it('accepts the shapes the backends actually mint', () => {
    for (const id of [
      '9f8e7d6c-1234-4abc-9def-0123456789ab',
      'ses_01JABCDEF',
      'session.2026-07-17',
    ]) {
      expect(isSafeSessionId(id)).toBe(true);
    }
  });
});

describe('terminalExecutable — PATH name or the configured executable', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('starts a path-name runner by its PATH name, even in dry-run', () => {
    vi.stubEnv('HSQ_DRY_RUN', '1');
    for (const runner of BUILT_IN_RUNNER_IDS) {
      const executable = runnerDefinition(runner).cli.terminalExecutable;
      if (runnerDefinition(runner).cli.interactive === false) { expect(terminalExecutable(runner)).toBeNull(); continue; }
      if (executable.kind === 'path-name') expect(terminalExecutable(runner)).toBe(executable.name);
    }
  });

  // No built-in runner declares a configured executable; the fixture stands for a plugin runner that does.
  it('quotes a configured executable, and refuses one the platform cannot spell', async () => {
    vi.resetModules();
    const { sealTestRunners } = await import('./runner-registry.testkit.ts');
    const { terminalExecutable: configuredExecutable } = await import('./runner-cli.ts');
    sealTestRunners(configuredFixtureRunner);
    vi.stubEnv(FIXTURE_BIN_ENV, '/opt/Some Agent/bin');
    expect(configuredExecutable('fixture', 'linux')).toBe("'/opt/Some Agent/bin'");
    vi.stubEnv(FIXTURE_BIN_ENV, '/opt/a"b/bin');
    expect(configuredExecutable('fixture', 'win32')).toBeNull();
  });
});
