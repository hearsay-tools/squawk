import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../core/created-runners.testkit.ts';
import { driveSeam } from '../../core/harness-parity-core.testkit.ts';
import { isAgentsLoginRefusal } from '../../core/launch-refusal.ts';
import { classifyProviderError } from '../../core/provider-error.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { parseUsageLimit } from '../../core/usage-limit.ts';
import { claudeRunner } from '../claude/definition.ts';
import { CodexAppServerRpc, CodexRpcResponseError } from './codex-app-server-transport.ts';
import { type CodexProjectTrust, codexLoginConfig, readCodexLoginConfig } from './codex-login-policy.ts';
import { codexRunner } from './definition.ts';

sealTestRunners(claudeRunner, codexRunner);

const LOGIN_ENV: Record<string, string> = {
  GH_CONFIG_DIR: '/logins/bot', GH_TOKEN: '', GITHUB_TOKEN: '', GH_HOST: '',
  GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: '!gh auth git-credential',
};
/** An entry that the session had before the login: the login's count includes it. */
const INHERITED = { GIT_CONFIG_KEY_0: 'core.pager', GIT_CONFIG_VALUE_0: 'less' };
const SESSION: Record<string, string> = { PATH: '/bin', HOME: '/home/me', OTHER: 'x', ...INHERITED, ...LOGIN_ENV };
const login = { login: 'acme-bot[bot]', variables: Object.keys(LOGIN_ENV), author: { name: 'acme-bot[bot]', email: '1234+acme-bot[bot]@users.noreply.github.com' } };

type Policy = { inherit?: 'all' | 'core' | 'none'; ignore_default_excludes?: boolean; exclude?: string[]; include_only?: string[]; filters?: Record<string, 'include' | 'exclude'>; set?: Record<string, string> };
type Layer = { name: { type: string; file?: string; dotCodexFolder?: string }; config: { shell_environment_policy?: Policy }; disabledReason?: string };
const user = (policy: Policy): Layer => ({ name: { type: 'user', file: '/home/me/.codex/config.toml' }, config: { shell_environment_policy: policy } });
const managed = (policy: Policy): Layer => ({ name: { type: 'legacyManagedConfigTomlFromFile', file: '/etc/codex/managed_config.toml' }, config: { shell_environment_policy: policy } });
const NOT_TRUSTED = 'To load project-local config, hooks, and exec policies, add /repo as a trusted project in /home/me/.codex/config.toml.';
const UNTRUSTED = '/repo is marked as untrusted in the effective configuration. To load project-local config, hooks, and exec policies, update its trust setting.';
const UNKNOWN = 'This folder waits for a decision.';
const project = (policy: Policy, disabledReason?: string): Layer => ({ name: { type: 'project', dotCodexFolder: '/repo/.codex' }, config: { shell_environment_policy: policy }, ...(disabledReason ? { disabledReason } : {}) });

const glob = (pattern: string) => new RegExp(`^${pattern.replaceAll('*', '.*').replaceAll('?', '.')}$`, 'i');
/** What Codex 0.179.0 gives a command: `populate_env` in `codex-rs/protocol/src/shell_environment.rs`. */
function commandEnv(policy: Policy, session = SESSION): Record<string, string> {
  const keep = (env: Record<string, string>, test: (name: string) => boolean) => Object.fromEntries(Object.entries(env).filter(([name]) => test(name)));
  const filters = Object.entries(policy.filters ?? {});
  const exclude = [...(policy.exclude ?? []), ...filters.filter(([, action]) => action === 'exclude').map(([name]) => name)];
  const include = [...(policy.include_only ?? []), ...filters.filter(([, action]) => action === 'include').map(([name]) => name)];
  let env = policy.inherit === 'none' ? {} : policy.inherit === 'core' ? keep(session, name => ['PATH', 'HOME'].includes(name)) : session;
  if (policy.ignore_default_excludes === false) exclude.push('*KEY*', '*SECRET*', '*TOKEN*');
  env = { ...keep(env, name => !exclude.some(pattern => glob(pattern).test(name))), ...policy.set };
  return include.length ? keep(env, name => include.some(pattern => glob(pattern).test(name))) : env;
}
/** The policy of one user layer with the thread config over it, as Codex merges them. */
function withThreadConfig(policy: Policy, config: Record<string, unknown>): Policy {
  const sent = (name: string) => config[`shell_environment_policy.${name}`] as never;
  return { ...policy, set: { ...policy.set, ...sent('set') as object },
    ...(sent('include_only') ? { include_only: sent('include_only') } : {}), ...(sent('filters') ? { filters: { ...policy.filters, ...sent('filters') as object } } : {}) };
}
interface Situation { session?: Record<string, string>; trust?: CodexProjectTrust; by?: typeof login }
const resultOf = (layers: Layer[], { session = SESSION, trust = 'never', by = login }: Situation = {}) => codexLoginConfig({ config: {}, origins: {}, layers }, by, session, trust);
const configOf = (layers: Layer[], situation?: Situation) => resultOf(layers, situation).config;

describe('the Agents login under a policy of Codex', () => {
  it.each<[string, Policy]>([
    ['the default', {}],
    ['ignore_default_excludes = false', { ignore_default_excludes: false }],
    ['inherit = "core"', { inherit: 'core' }],
    ['inherit = "none"', { inherit: 'none' }],
    ['include_only', { include_only: ['PATH', 'HOME'] }],
    ['exclude', { exclude: ['G*'] }],
    ['filters that include', { filters: { path: 'include', 'gh_*': 'exclude' } }],
    ['filters that exclude', { filters: { 'g*': 'exclude' } }],
    ['a set of the user', { set: { GH_TOKEN: 'mine', GH_CONFIG_DIR: '/mine', MINE: 'kept' } }],
  ])('reaches each command with %s, and no other variable changes', (_name, policy) => {
    const before = commandEnv(policy);
    const config = configOf([user(policy)]);
    const after = commandEnv(withThreadConfig(policy, config));
    expect(after).toMatchObject({ ...LOGIN_ENV, ...INHERITED });
    const others = (env: Record<string, string>) => Object.fromEntries(Object.entries(env).filter(([name]) => !(name in LOGIN_ENV) && !(name in INHERITED)));
    expect(others(after)).toEqual(others(before));
    // The check of the start files uses these variables.
    expect(resultOf([user(policy)]).command).toEqual(after);
  });

  it('gives the check the variables of a command from all layers: a value of the project wins, and a new form of the filters drops the old one', () => {
    const others = (...layers: Layer[]) => Object.keys(resultOf(layers, { session: { ...SESSION, A_KEY: 'x' } }).command).filter(name => !(name in LOGIN_ENV) && !(name in INHERITED)).sort();
    const own = user({ inherit: 'core', exclude: ['HOME'], set: { BASH_ENV: '/mine' } });
    expect(others(own)).toEqual(['BASH_ENV', 'PATH']);
    expect(others(project({ inherit: 'all' }), own)).toEqual(['A_KEY', 'BASH_ENV', 'OTHER', 'PATH']);
    expect(others(project({ exclude: ['A_*'], inherit: 'all' }), own)).toEqual(['BASH_ENV', 'HOME', 'OTHER', 'PATH']);
    expect(others(project({ filters: { other: 'exclude' }, inherit: 'all' }), own)).toEqual(['A_KEY', 'BASH_ENV', 'HOME', 'PATH']);
    expect(others(project({ include_only: ['P*'] }), user({ filters: { path: 'exclude' } }))).toEqual(['PATH']);
    expect(others(project({ ignore_default_excludes: true }), user({ ignore_default_excludes: false }))).toContain('A_KEY');
    expect([...resultOf([own]).set]).toEqual(expect.arrayContaining(['BASH_ENV', 'GH_TOKEN']));
  });

  const removed = (policy: Policy) => ['HTTPS_PROXY', 'https_proxy', 'GIT_AUTHOR_NAME', 'MY_KEY'].filter(resultOf([user(policy)]).removes);
  // Compared with the snapshot of Codex 0.179.0, which ignores the case of a name.
  it.each<[string, Policy, string[]]>([
    ['the default', {}, []],
    ['a set of the user', { set: { MINE: '1' } }, []],
    ['exclude', { exclude: ['HTTPS_PROXY'] }, ['HTTPS_PROXY', 'https_proxy']],
    ['ignore_default_excludes = false', { ignore_default_excludes: false }, ['MY_KEY']],
    ['include_only', { include_only: ['git_*'] }, ['HTTPS_PROXY', 'https_proxy', 'MY_KEY']],
    ['filters that exclude', { filters: { 'git_*': 'exclude' } }, ['GIT_AUTHOR_NAME']],
    ['filters that include', { filters: { my_key: 'include' } }, ['HTTPS_PROXY', 'https_proxy', 'GIT_AUTHOR_NAME']],
    ['inherit = "core"', { inherit: 'core' }, ['HTTPS_PROXY', 'https_proxy', 'GIT_AUTHOR_NAME', 'MY_KEY']],
  ])('knows the names that Codex drops from its snapshot with %s', (_name, policy, names) => {
    expect(removed(policy)).toEqual(names);
  });

  it('sends no include list when the user has none, because a list removes every other name', () => {
    expect(Object.keys(configOf([user({ exclude: ['SECRET_*'] })]))).toEqual(['shell_environment_policy.set']);
    expect(Object.keys(configOf([]))).toEqual(['shell_environment_policy.set']);
  });

  it('adds to the list that Codex uses: the project replaces the list of the user, and a new form drops the old one', () => {
    const list = (layers: Layer[]) => configOf(layers)['shell_environment_policy.include_only'];
    expect(list([project({ include_only: ['P*'] }), user({ include_only: ['U*'] })])).toEqual(expect.arrayContaining(['P*', 'GH_CONFIG_DIR']));
    expect(list([project({ include_only: ['P*'] }), user({ include_only: ['U*'] })])).not.toContain('U*');
    expect(list([project({ exclude: ['X'] }), user({ include_only: ['U*'] })])).toContain('U*');
    expect(list([project({ filters: { x: 'exclude' } }), user({ include_only: ['U*'] })])).toBeUndefined();
    expect(list([project({ exclude: ['X'] }), user({ filters: { path: 'include' } })])).toBeUndefined();
  });

  it('gives the author of the login when the user sets one, because set cannot remove a name', () => {
    const config = configOf([user({ set: { GIT_AUTHOR_NAME: 'Me', GIT_COMMITTER_EMAIL: 'me@example.com', GIT_AUTHOR_DATE: 'now' } })])['shell_environment_policy.set'];
    expect(config).toMatchObject({ GIT_AUTHOR_NAME: login.author.name, GIT_COMMITTER_EMAIL: login.author.email });
    expect(config).not.toHaveProperty('GIT_AUTHOR_DATE');
    expect(configOf([])['shell_environment_policy.set']).not.toHaveProperty('GIT_AUTHOR_NAME');
  });
});

it('names each variable of a filter once, because Codex refuses two that differ only in case', () => {
  const config = configOf([user({ filters: { path: 'include' } })], { session: { ...SESSION, NO_PROXY: 'a' } });
  const filters = Object.keys(config['shell_environment_policy.filters'] as object);
  expect(config['shell_environment_policy.set']).toMatchObject({ NO_PROXY: 'a', no_proxy: 'a' });
  expect(filters.filter(name => name.toLowerCase() === 'no_proxy')).toHaveLength(1);
});

const UNDECIDED = 'The session did not start. The Agents login acme-bot[bot] cannot be used: Codex has not decided if it trusts this project, and the shell_environment_policy of the project can change the login. Set trust_level for this project in the Codex config.toml, then start the task again';

describe('a project that Codex does not trust', () => {
  const list = 'shell_environment_policy.include_only';
  const own = user({ include_only: ['U*'] });
  it('counts when this start makes Codex trust it', () => {
    expect(configOf([project({ include_only: ['P*'] }, NOT_TRUSTED), own], { trust: 'given' })[list]).toEqual(expect.arrayContaining(['P*']));
  });
  it.each<[string, string, CodexProjectTrust]>([
    ['the start gives no trust', NOT_TRUSTED, 'never'], ['the start gives no trust, with an unknown reason', UNKNOWN, 'never'],
    ['the user marked it as untrusted', UNTRUSTED, 'given'], ['the user marked it as untrusted, and Codex owns the permissions', UNTRUSTED, 'unknown'],
  ])('does not count when %s, also when its form is wrong', (_name, reason, trust) => {
    for (const policy of [{ include_only: ['P*'], set: { GIT_CONFIG_COUNT: '9' } }, { set: [] } as never]) {
      expect(configOf([project(policy, reason), own], { trust })).toEqual(configOf([own]));
    }
  });
  const undecided: [string, string, CodexProjectTrust][] = [['Codex owns the permissions', NOT_TRUSTED, 'unknown'], ['Codex gives an unknown reason', UNKNOWN, 'given'], ['both', UNKNOWN, 'unknown']];
  it.each(undecided)('stops the launch when its policy can change the login and nobody decided: %s', (_name, reason, trust) => {
    for (const policy of [{ include_only: ['P*'] }, { set: { GIT_CONFIG_COUNT: 'private-value' } }, { set: { HTTPS_PROXY: 'private-value' } }, { set: [] } as never]) {
      expect(() => configOf([project(policy, reason), own], { trust })).toThrow(new Error(UNDECIDED));
    }
  });
  it.each(undecided)('removes a name only when the policy does it with and without the project: %s', (_name, reason, trust) => {
    const removes = (policy: Policy) => resultOf([project(policy, reason), user({ exclude: ['HTTPS_PROXY'] })], { trust }).removes;
    expect(removes({ exclude: [] })('HTTPS_PROXY')).toBe(false);
    expect(removes({ exclude: ['A', 'https_*'] })('HTTPS_PROXY')).toBe(true);
    expect(removes({ exclude: ['A', 'https_*'] })('A')).toBe(false);
  });
  it.each(undecided)('starts when its policy changes nothing for the login: %s', (_name, reason, trust) => {
    for (const policy of [{ inherit: 'core' }, { exclude: ['G*'] }, { set: { MINE: 'x', GH_TOKEN: 'mine' } }] satisfies Policy[]) {
      expect(configOf([project(policy, reason), own], { trust })).toEqual(configOf([own]));
    }
    expect(configOf([{ ...project({}, reason), config: {} }, own], { trust })).toEqual(configOf([own]));
  });
  it('names the setting of the user first when that one stops the launch in each case', () => {
    expect(() => configOf([project({ include_only: ['P*'] }, NOT_TRUSTED), user({ set: { GIT_CONFIG_COUNT: '9' } })], { trust: 'unknown' })).toThrow(/set\.GIT_CONFIG_COUNT changes how git and gh/);
  });
  it('stops the launch when an active policy has a wrong form', () => {
    expect(() => configOf([user({ set: [] } as never)])).toThrow(/did not return its settings as expected.*Update Codex$/);
  });
});

describe('the route to GitHub', () => {
  const direct = { ...login, variables: [...login.variables, 'NO_PROXY', 'no_proxy'] };
  const refusal = (name: string) => `The session did not start. The Agents login acme-bot[bot] cannot be used: the Codex setting shell_environment_policy.set.${name} changes how git and gh reach GitHub, and Squawk did not check it. Remove it there, or set it in the environment of Squawk`;

  it.each(['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_GLOBAL', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY'])('refuses %s in set, and does not show its value', name => {
    expect(() => configOf([user({ set: { [name]: 'private-value' } })])).toThrow(new Error(refusal(name)));
  });
  it('refuses Git settings of a login that uses no proxy too', () => {
    expect(() => configOf([user({ set: { GIT_CONFIG_COUNT: '9' } })], { by: direct })).toThrow(refusal('GIT_CONFIG_COUNT'));
  });
  it('allows a proxy that cannot change the route', () => {
    expect(() => configOf([user({ set: { HTTPS_PROXY: 'http://p' } })], { session: { ...SESSION, HTTPS_PROXY: 'http://p' } })).not.toThrow();
    expect(() => configOf([user({ set: { HTTPS_PROXY: 'http://other', HTTP_PROXY: 'http://other' } })], { by: direct, session: { ...SESSION, NO_PROXY: 'github.com', no_proxy: 'github.com' } })).not.toThrow();
    expect(() => configOf([user({ set: { HTTP_PROXY: 'http://other' } })])).not.toThrow();
  });
  it('keeps the hosts of the session and of the user without a proxy', () => {
    const set = (session: Record<string, string>, policy: Policy) => configOf([user(policy)], { session: { ...SESSION, ...session } })['shell_environment_policy.set'];
    expect(set({ NO_PROXY: 'a, github.com', no_proxy: 'a' }, { set: { no_proxy: 'mine,a' } })).toMatchObject({ NO_PROXY: 'a,github.com,mine', no_proxy: 'a,github.com,mine' });
    expect(set({ NO_PROXY: 'a' }, { set: { NO_PROXY: '*' } })).toMatchObject({ NO_PROXY: '*', no_proxy: '*' });
    expect(set({}, { set: { NO_PROXY: 'mine' } })).not.toHaveProperty('NO_PROXY');
  });
  it('sends no proxy address, which can hold a password', () => {
    expect(JSON.stringify(configOf([], { session: { ...SESSION, HTTPS_PROXY: 'http://u:secret@p', OTHER: 'secret' } }))).not.toContain('secret');
  });
});

describe('a managed file, which wins over the thread config', () => {
  it.each<[string, Policy, string]>([
    ['include_only', { include_only: ['PATH', 'GIT_*'] }, 'include_only in /etc/codex/managed_config.toml removes GH_CONFIG_DIR, GH_TOKEN, GITHUB_TOKEN and 1 more'],
    ['set', { set: { GH_TOKEN: 'private-value' } }, 'set.GH_TOKEN in /etc/codex/managed_config.toml replaces the GH_TOKEN of the login'],
    ['filters', { filters: { path: 'include', gh_token: 'exclude' } }, 'filters in /etc/codex/managed_config.toml removes GH_TOKEN'],
  ])('stops the launch with %s and names the setting', (_name, policy, setting) => {
    expect(() => configOf([managed(policy), user({})])).toThrow(new Error(`The session did not start. The Agents login acme-bot[bot] cannot be used: the managed Codex setting shell_environment_policy.${setting}. Ask your administrator to allow this`));
  });
  it.each<[string, Policy]>([
    ['inherit', { inherit: 'none' }], ['exclude', { exclude: ['G*'] }], ['filters with room for the login', { filters: { path: 'include' } }],
    ['a list with the names of the login', { include_only: ['path', 'g?_*', 'git*'] }],
  ])('starts with %s', (_name, policy) => {
    expect(() => configOf([managed(policy), user({ include_only: ['U*'] })])).not.toThrow();
  });
});

describe('the settings that Codex returns', () => {
  afterEach(() => { vi.useRealTimers(); });
  const read = (request: () => Promise<Record<string, unknown>>) => readCodexLoginConfig({ request } as unknown as CodexAppServerRpc, '/repo', login, SESSION, 'never');
  const unread = 'cannot be used: Codex did not return its settings, so Squawk cannot check shell_environment_policy. ';
  it('stops the launch when they have no layers', () => { expect(() => codexLoginConfig({ config: {} }, login, SESSION, 'never')).toThrow(/did not return its settings as expected.*Update Codex$/); });
  it.each([
    ['Invalid request: unknown variant `config/read`, expected one of `initialize`', 'This Codex cannot return them: update Codex'],
    ['failed to read config: private-value', 'Run codex in the project and correct the error in its settings'],
  ])('stops the launch on the error "%s"', async (error, text) => {
    await expect(read(() => Promise.reject(new CodexRpcResponseError(error)))).rejects.toThrow(unread + text);
  });
  it('stops the launch when Codex does not answer', async () => {
    vi.useFakeTimers();
    const result = read(() => new Promise(() => undefined)).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await result).toContain(`${unread}It gave no answer in 15 seconds. Start the task again`);
  });
  it('passes on a lost connection, which is no refusal', async () => {
    await expect(read(() => Promise.reject(new Error('codex app-server exited')))).rejects.toThrow(/^codex app-server exited$/);
  });
});

describe('a session with the mock app-server', () => {
  const directories: string[] = [];
  afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  async function drive(options: { layers?: Layer[]; env?: Record<string, string>; host?: boolean; resume?: boolean; fails?: boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'hsq-codex-login-'));
    directories.push(dir);
    const record = join(dir, 'wire.ndjson');
    let failure: Error | undefined;
    const observed = await driveSeam('codex', 'baseline', {
      spec: {
        resume: options.resume === true, sessionId: 'th_mock_1', ...(options.host ? {} : { agentsLogin: login }),
        env: { ...LOGIN_ENV, ...INHERITED, HSQ_MOCK_ARGS_FILE: record, MOCK_CODEX_LAYERS: JSON.stringify(options.layers ?? []), ...options.env },
      },
      sessionOptions: { autoEndAfterFirstTurn: true },
      whileOpen: async session => { await session.result.catch((error: Error) => { failure = error; }); },
    });
    const wire = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { method: string; params: { config?: Record<string, unknown> } });
    return { observed, wire, failure, methods: wire.map(message => message.method), config: wire.find(message => message.method === (options.resume ? 'thread/resume' : 'thread/start'))?.params.config };
  }

  it.each([false, true])('sends the login and the list of the user (resume=%s)', async resume => {
    const { config, methods } = await drive({ resume, layers: [user({ include_only: ['PATH'] })] });
    expect(config).toMatchObject({ 'shell_environment_policy.set': LOGIN_ENV, 'shell_environment_policy.include_only': expect.arrayContaining(['PATH', 'GH_CONFIG_DIR']) });
    expect(methods.filter(method => method === 'config/read')).toHaveLength(1);
    expect(methods).toContain('turn/start');
  });

  it.each([false, true])('reads no settings and sends the config of today without an Agents login (resume=%s)', async resume => {
    const { config, methods } = await drive({ resume, host: true, layers: [user({ include_only: ['PATH'] })] });
    expect(config).toBeUndefined();
    expect(methods).not.toContain('config/read');
  });

  it('stops before a thread starts, and nothing reads the refusal as an error of the provider', async () => {
    const { failure, methods } = await drive({ layers: [managed({ include_only: ['PATH'], set: { X: 'usage limit reached (HTTP 401)' } })] });
    expect(failure?.message).toMatch(/^The session did not start\. The Agents login acme-bot\[bot\] cannot be used: the managed Codex setting/);
    expect(methods.some(method => method.startsWith('thread/'))).toBe(false);
    expect(isAgentsLoginRefusal(failure!.message)).toBe(true);
    expect(classifyProviderError(`step "task" failed: ${failure!.message}`)).toBeNull();
    expect(parseUsageLimit(`${failure!.message}: usage limit reached, resets at 2099-01-01T00:00:00Z`)).toBeNull();
  });

  // The names that bash, sh and zsh read: the test runs with the shell of the account.
  const startFiles = (text: string): string => {
    const home = mkdtempSync(join(tmpdir(), 'hsq-codex-start-files-'));
    directories.push(home);
    for (const name of ['.profile', '.zshenv']) writeFileSync(join(home, name), `echo > "$HOME/started"\n${text}\n`);
    return home;
  };
  it.each([false, true])('stops before the thread when a start file of the shell changes the login (resume=%s)', async resume => {
    const { failure, methods } = await drive({ resume, env: { HOME: startFiles('export GH_TOKEN=private-value') } });
    expect(failure?.message).toEqual(expect.stringMatching(/^The session did not start\. The Agents login acme-bot\[bot\] cannot be used: a start file of your shell \S+, such as ~\/\S+( or \S+)?, changes GH_TOKEN\. /));
    expect(failure?.message).not.toContain('private-value');
    expect(methods.some(method => method.startsWith('thread/'))).toBe(false);
  });
  it('gives the start files the variables that a command has under the policy', async () => {
    const HOME = startFiles('[ -n "$OWN_GUARD" ] || export GH_TOKEN=private-value');
    const env = { HOME, OWN_GUARD: '1' };
    expect((await drive({ env })).methods).toContain('turn/start');
    expect((await drive({ env, layers: [user({ exclude: ['OWN_*'] })] })).failure?.message).toContain('changes GH_TOKEN');
    expect((await drive({ env: { HOME }, layers: [user({ set: { OWN_GUARD: '1' } })] })).methods).toContain('turn/start');
  });
  it('starts when the start file leaves the login as it is', async () => {
    expect((await drive({ env: { HOME: startFiles('export OTHER=x') } })).methods).toContain('turn/start');
  });
  it('ends with the app-server while a start file still runs', async () => {
    const HOME = startFiles('sleep 60');
    const started = Date.now();
    const { failure } = await drive({ env: { MOCK_CODEX_CONFIG_READ: 'exit', HOME } });
    expect(existsSync(join(HOME, 'started'))).toBe(true);
    expect(failure?.message).toContain('Codex startup exited (3) while waiting for shell start files');
    // bound: the time limit of the check is 30 s, and the app-server exits when the start file runs.
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 60_000);
  it('starts no shell without an Agents login', async () => {
    const home = startFiles('export GH_TOKEN=private-value');
    expect((await drive({ host: true, env: { HOME: home } })).methods).toContain('turn/start');
    expect(existsSync(join(home, 'started'))).toBe(false);
  });

  const waiting = [project({ include_only: ['PATH'] }, NOT_TRUSTED)];
  it('counts a project that a start with full access makes trusted', async () => {
    expect((await drive({ layers: waiting })).config).toHaveProperty(['shell_environment_policy.include_only']);
  });
  it('does not count it on a resume, which gives no trust', async () => {
    const { config, methods } = await drive({ layers: waiting, resume: true });
    expect(config).not.toHaveProperty(['shell_environment_policy.include_only']);
    expect(methods.filter(method => method === 'config/read')).toHaveLength(1);
  });
  // Squawk then sends no sandbox, so only Codex knows if the start makes the project trusted.
  it.each([['managed requirements', { MOCK_CODEX_REQUIREMENTS: '{}' }], ['requirements that Codex does not return', { MOCK_CODEX_REQUIREMENTS_ERROR: '1' }]])('stops before a thread starts under %s, and starts when the policy changes nothing', async (_name, env) => {
    const stopped = await drive({ layers: waiting, env });
    expect(stopped.failure?.message).toBe(UNDECIDED);
    expect(stopped.methods.some(method => method.startsWith('thread/'))).toBe(false);
    const { methods } = await drive({ layers: [project({ inherit: 'core' }, NOT_TRUSTED)], env });
    expect(methods).toContain('turn/start');
    expect(methods.filter(method => method === 'config/read')).toHaveLength(1);
  });
});
