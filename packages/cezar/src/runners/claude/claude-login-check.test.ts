import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkClaudeSettings, ClaudeLoginCheck } from './claude-login-check.ts';
import { login, LOGIN_ENV } from './claude-login.testkit.ts';

type Env = Record<string, unknown>;
const SESSION: Record<string, string> = { PATH: '/bin', ...LOGIN_ENV };
const SENT = { source: 'flagSettings', settings: { crossSessionInbound: 'refuse', env: { CLAUDE_CODE_SHELL_PREFIX: '/tmp/program' } } };
const source = (name: string, env?: Env) => ({ source: name, settings: { model: 'opus', ...(env ? { env } : {}) } });
/** An answer with the sources from the lowest to the highest; only the managed ones are above what Squawk sends. */
const answer = (...sources: ReturnType<typeof source>[]) => {
  const managed = sources.filter(({ source: name }) => name === 'policySettings');
  return { effective: {}, sources: [...sources.filter(item => !managed.includes(item)), SENT, ...managed] };
};
const check = (value: unknown, session = SESSION, by = login) => () => { checkClaudeSettings(value, by, session); };
const refusal = (reason: string) => new Error(`The session did not start. The Agents login acme-bot[bot] cannot be used: ${reason}`);
const FILES: [string, string][] = [['userSettings', 'user'], ['projectSettings', 'project'], ['localSettings', 'local']];
const ALL: [string, string][] = [...FILES, ['policySettings', 'managed']];

describe('the settings that stop the launch', () => {
  it.each(ALL)('not those that the program changes back (%s)', name => {
    expect(check(answer(source(name, { GH_TOKEN: 'mine', GH_CONFIG_DIR: '/mine', GIT_AUTHOR_NAME: 'Me', CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: 1, BASH_ENV: '/x', NO_PROXY: '' })))).not.toThrow();
  });
  it('not files without env', () => { expect(check(answer(source('userSettings'), { source: 'localSettings', settings: { env: null } } as never))).not.toThrow(); });

  const prefix = { CLAUDE_CODE_SHELL_PREFIX: 'private-value' };
  it.each(FILES)('a program of the user for each command, with its place (%s)', (name, scope) => {
    expect(check(answer(source(name, prefix)))).toThrow(refusal(`the Claude Code setting env.CLAUDE_CODE_SHELL_PREFIX in the ${scope} settings starts each command, and Squawk needs it for the login. Remove it there`));
  });
  it('not an empty one, which starts nothing', () => { expect(check(answer(source('projectSettings', { CLAUDE_CODE_SHELL_PREFIX: '' })))).not.toThrow(); });
  it.each(['private-value', ''])('a managed one, also when it is empty ("%s")', value => {
    expect(check(answer(source('policySettings', { CLAUDE_CODE_SHELL_PREFIX: value })))).toThrow(refusal('the managed Claude Code setting env.CLAUDE_CODE_SHELL_PREFIX replaces the program that gives each command the login. Ask your administrator to remove it'));
  });
  it('one in the environment of the session', () => {
    expect(check(answer(), { ...SESSION, ...prefix })).toThrow(refusal('the variable CLAUDE_CODE_SHELL_PREFIX in the environment of the session starts each command, and Squawk needs it for the login. Remove it there'));
  });

  const route = (name: string, scope: string) => refusal(`the Claude Code setting env.${name} in the ${scope} settings changes how git and gh reach GitHub, and Squawk did not check it. Remove it there, or set it in the environment of Squawk`);
  it.each(['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_GLOBAL', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY'])('%s, which changes the route to GitHub', name => {
    for (const [file, scope] of ALL) expect(check(answer(source(file, { [name]: 'private-value' })))).toThrow(route(name, scope));
  });
  it('the setting that wins, when two files have it', () => {
    expect(check(answer(source('userSettings', { HTTPS_PROXY: 'http://a' }), source('localSettings', { HTTPS_PROXY: 'http://b' })))).toThrow(route('HTTPS_PROXY', 'local'));
    expect(check(answer(source('userSettings', { HTTPS_PROXY: 'http://a' }), source('localSettings', { HTTPS_PROXY: 'http://b' })), { ...SESSION, HTTPS_PROXY: 'http://b' })).not.toThrow();
  });
  it('not a proxy that cannot change the route', () => {
    const direct = { ...login, variables: [...login.variables, 'NO_PROXY', 'no_proxy'] };
    expect(check(answer(source('userSettings', { HTTPS_PROXY: 'http://p' })), SESSION, direct)).not.toThrow();
    expect(check(answer(source('userSettings', { HTTP_PROXY: 'http://p' })))).not.toThrow();
    expect(check(answer(source('userSettings', { GIT_CONFIG_COUNT: '9' })), SESSION, direct)).toThrow(route('GIT_CONFIG_COUNT', 'user'));
  });

  it.each<[string, Record<string, string>, Record<string, string>, boolean]>([
    ['an empty one, when the session has none', {}, { HTTPS_PROXY: '', all_proxy: '' }, true],
    ['the one of the session, in the other case', { https_proxy: 'http://p' }, { HTTPS_PROXY: 'http://p' }, true],
    ['an empty one over the one of the session', { HTTPS_PROXY: 'http://p' }, { https_proxy: '' }, false],
    ['an empty one over ALL_PROXY', { ALL_PROXY: 'http://p' }, { HTTPS_PROXY: '' }, false],
    ['the one that only some tools use, for all of them', { HTTPS_PROXY: 'http://a', https_proxy: 'http://b' }, { HTTPS_PROXY: 'http://b' }, false],
  ])('a proxy only when it changes the one of the session: %s', (_name, own, env, starts) => {
    const run = check(answer(source('userSettings', env)), { ...SESSION, ...own });
    if (starts) expect(run).not.toThrow();
    else expect(run).toThrow(route(Object.keys(env)[0]!, 'user'));
  });

  it.each<[string, unknown]>([
    ['nothing', undefined], ['no sources', { effective: {} }], ['no source from Squawk', { sources: [source('userSettings', prefix)] }],
    ['env in another form', { sources: [{ source: 'userSettings', settings: { env: ['private-value'] } }, SENT] }],
  ])('an answer that Squawk cannot read: %s', (_name, value) => {
    expect(check(value)).toThrow(refusal('this Claude Code did not return its settings as expected, so Squawk cannot check them. Update Claude Code'));
  });
});

describe('the check before the first message', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  function start() {
    const written: Record<string, unknown>[] = [];
    const sent: string[] = [];
    const refused: string[] = [];
    const login_ = new ClaudeLoginCheck(login, SESSION, { write: frame => { written.push(frame); }, refused: error => { refused.push(error.message); } });
    const id = written[0]!.request_id;
    const respond = (response: Record<string, unknown>, request_id = id) => login_.handle({ type: 'control_response', response: { request_id, ...response } } as never);
    const hook = (subtype: string, hook_id: string) => login_.handle({ type: 'system', subtype, hook_id });
    return { check: login_, written, sent, refused, respond, hook, send: (text: string) => { login_.send(() => { sent.push(text); }); } };
  }
  const passes = { subtype: 'success', response: answer() };
  const unread = 'cannot be used: Claude Code did not return its settings, so Squawk cannot check them. ';

  it('asks first, holds the messages, and sends them in their order after the answer', () => {
    const { written, sent, refused, respond, send } = start();
    expect(written).toEqual([{ type: 'control_request', request_id: expect.any(String), request: { subtype: 'get_settings' } }]);
    send('a'); send('b');
    expect(respond(passes, 'another')).toBe(false);
    expect(sent).toEqual([]);
    expect(respond(passes)).toBe(true);
    send('c');
    expect(sent).toEqual(['a', 'b', 'c']);
    vi.advanceTimersByTime(60_000);
    expect(refused).toEqual([]);
  });
  it('sends nothing after a refusal, and takes a second answer, which holds settings too', () => {
    const { sent, refused, respond, send } = start();
    send('a');
    expect(respond({ subtype: 'success', response: answer(source('userSettings', { CLAUDE_CODE_SHELL_PREFIX: 'private-value' })) })).toBe(true);
    expect(refused).toEqual([expect.stringContaining('env.CLAUDE_CODE_SHELL_PREFIX in the user settings')]);
    expect(respond(passes)).toBe(true);
    expect(sent).toEqual([]);
    expect(refused).toHaveLength(1);
  });
  it.each([
    ['Unsupported control request subtype: get_settings', 'This Claude Code cannot return them: update Claude Code'],
    ['private-value is not valid', 'Run claude in the project and correct the error in its settings'],
  ])('refuses on the error "%s"', (error, text) => {
    const { refused, respond } = start();
    respond({ subtype: 'error', error });
    expect(refused).toEqual([expect.stringContaining(unread + text)]);
  });
  it('refuses after 15 seconds without an answer', () => {
    const { refused } = start();
    vi.advanceTimersByTime(14_999);
    expect(refused).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(refused).toEqual([expect.stringContaining(`${unread}It gave no answer in 15 seconds. Start the task again`)]);
  });
  it('does not count the time of the SessionStart hooks, after which Claude Code answers', () => {
    const { refused, hook } = start();
    expect(hook('hook_started', 'a')).toBe(false);
    hook('hook_started', 'b'); hook('hook_response', 'a');
    vi.advanceTimersByTime(600_000);
    expect(refused).toEqual([]);
    hook('hook_response', 'b');
    vi.advanceTimersByTime(15_000);
    expect(refused).toHaveLength(1);
  });
  it('ends with the session', () => {
    const { check: ended, sent, refused, respond, hook, send } = start();
    send('a');
    ended.close();
    respond(passes); hook('hook_started', 'a'); hook('hook_response', 'a');
    vi.advanceTimersByTime(60_000);
    expect([sent, refused]).toEqual([[], []]);
  });
});
