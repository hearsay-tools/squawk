import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import '../../core/created-runners.testkit.ts';
import { driveSeam } from '../../core/harness-parity-core.testkit.ts';
import { isAgentsLoginRefusal } from '../../core/launch-refusal.ts';
import { classifyProviderError } from '../../core/provider-error.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { parseUsageLimit } from '../../core/usage-limit.ts';
import { codexRunner } from '../codex/definition.ts';
import { type ClaudeCommand, claudeCommandEnv, gitEntries, login, LOGIN_ENV } from './claude-login.testkit.ts';
import { claudeRunner } from './definition.ts';

sealTestRunners(claudeRunner, codexRunner);

const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

interface Options { sources?: unknown[]; error?: string; host?: boolean; resume?: boolean; env?: Record<string, string>; command?: ClaudeCommand }
/** A session with the mock Claude Code. `command`: what one of its commands gets while the session is open. */
async function drive(options: Options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hsq-claude-login-'));
  directories.push(dir);
  const record = join(dir, 'args.ndjson');
  const env = { ...LOGIN_ENV, TMPDIR: dir, HSQ_MOCK_ARGS_FILE: record, HSQ_MOCK_CLAUDE_SETTINGS: JSON.stringify(options.sources ?? []), HSQ_MOCK_CLAUDE_SETTINGS_ERROR: options.error ?? '', ...options.env };
  let failure: Error | undefined;
  let command: Record<string, string> = {};
  const settings = () => {
    const args = JSON.parse(readFileSync(record, 'utf8').trim().split('\n').at(-1)!) as string[];
    return JSON.parse(args[args.indexOf('--settings') + 1]!) as { crossSessionInbound?: string; env?: Record<string, string> };
  };
  const observed = await driveSeam('claude', 'baseline', {
    spec: { env, resume: options.resume === true, ...(options.host ? {} : { agentsLogin: login }) },
    sessionOptions: options.command ? {} : { autoEndAfterFirstTurn: true },
    whileOpen: async (session, seen) => {
      if (options.command) {
        while (!seen.v1.some(event => event.type === 'turn-end' || event.type === 'error')) await new Promise(resolve => { setTimeout(resolve, 10); }); // bound: driveSeam ends the session at its timeout, which gives an error
        command = claudeCommandEnv({ PATH: process.env.PATH!, HOME: dir, ...env }, { ...options.command, sent: settings().env ?? {} });
        session.end();
      }
      await session.result.catch((error: Error) => { failure = error; });
    },
  });
  return { observed, failure, command, sent: settings(), answered: observed.v1.some(event => event.type === 'text') };
}

describe('a command of Claude Code with an Agents login', () => {
  const token = { GH_TOKEN: 'mine' };
  it.each<[string, ClaudeCommand]>([
    ['GH_TOKEN in the user settings', { settings: [token] }],
    ['GH_TOKEN in the project settings', { settings: [{}, token] }],
    ['GH_TOKEN in the local settings', { settings: [{}, {}, token] }],
    ['CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1', { settings: [{ CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' }] }],
    ['a managed GH_TOKEN', { managed: token }],
    ['an author in the user settings', { settings: [{ GIT_AUTHOR_NAME: 'Me', GIT_COMMITTER_EMAIL: 'me@example.com' }] }],
    ['a GH_TOKEN of a start file', { snapshot: 'export GH_TOKEN=mine' }],
    ['a GH_TOKEN for a hook', { settings: [token], way: 'hook' }],
    ['a GH_TOKEN for a hook with an args list', { settings: [token], way: 'args' }],
  ])('uses it with %s', async (_name, command) => {
    const { command: env, answered } = await drive({ command });
    expect(env).toMatchObject({ GH_CONFIG_DIR: '/logins/bot', GH_TOKEN: '', GITHUB_TOKEN: '', GH_HOST: '' });
    expect(gitEntries(env).at(-1)).toBe('credential.helper=!gh auth git-credential');
    expect(env).not.toHaveProperty('GIT_AUTHOR_NAME');
    expect(env).not.toHaveProperty('GIT_COMMITTER_EMAIL');
    expect(answered).toBe(true);
  });
});

describe('a session of Claude Code', () => {
  it.each([false, true])('gets the program for its commands, which goes away with it (resume=%s)', async resume => {
    const { sent, answered, failure } = await drive({ resume, sources: [{ source: 'userSettings', settings: { env: { GH_TOKEN: 'mine' } } }] });
    expect(sent).toEqual({ crossSessionInbound: 'refuse', env: { GH_CONFIG_DIR: '/logins/bot', GH_TOKEN: '', GITHUB_TOKEN: '', GH_HOST: '', CLAUDE_CODE_SHELL_PREFIX: expect.stringContaining('/.hsq-login-') } });
    expect(existsSync(sent.env!.CLAUDE_CODE_SHELL_PREFIX!)).toBe(false);
    expect([answered, failure]).toEqual([true, undefined]);
  });

  it.each([false, true])('gets the settings of today without an Agents login, and is not asked for its own (resume=%s)', async resume => {
    const { sent, answered, failure } = await drive({ host: true, resume, error: 'this error would stop the launch' });
    expect(sent).toEqual({ crossSessionInbound: 'refuse' });
    expect([answered, failure]).toEqual([true, undefined]);
  });

  it.each([false, true])('stops before the first message, and nothing reads the refusal as an error of the provider (resume=%s)', async resume => {
    const { failure, observed, sent, answered } = await drive({ resume, sources: [{ source: 'projectSettings', settings: { env: { CLAUDE_CODE_SHELL_PREFIX: 'usage limit reached (HTTP 401)' } } }] });
    expect(failure?.message ?? 'no refusal').toMatch(/^The session did not start\. The Agents login acme-bot\[bot\] cannot be used: the Claude Code setting env\.CLAUDE_CODE_SHELL_PREFIX in the project settings/);
    expect(answered).toBe(false);
    expect(observed.v1.filter(event => event.type === 'error')).toEqual([expect.objectContaining({ message: failure!.message })]);
    expect(JSON.stringify([observed.v1, observed.v2])).not.toContain('usage limit');
    expect(existsSync(sent.env!.CLAUDE_CODE_SHELL_PREFIX!)).toBe(false);
    expect(isAgentsLoginRefusal(failure!.message)).toBe(true);
    expect(classifyProviderError(`step "task" failed: ${failure!.message}`)).toBeNull();
    expect(parseUsageLimit(`${failure!.message}: usage limit reached, resets at 2099-01-01T00:00:00Z`)).toBeNull();
  });

  it('stops when Claude Code gives an error in place of its settings, and does not show it', async () => {
    const { failure, observed, answered } = await drive({ error: 'private-value' });
    expect(failure?.message ?? 'no refusal').toMatch(/did not return its settings.*correct the error in its settings$/);
    expect(failure!.message).not.toContain('private-value');
    expect(JSON.stringify([observed.v1, observed.v2])).not.toContain('private-value');
    expect(answered).toBe(false);
  });
});
