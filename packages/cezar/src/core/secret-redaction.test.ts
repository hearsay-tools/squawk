import { afterEach, describe, expect, it } from 'vitest';
import { activeMcpSecretValues, clearRuntimeSecrets, collectSecretValues, redactDeep, redactSecrets, REDACTED, registerProviderSecret, registerRuntimeSecret } from './secret-redaction.ts';

/**
 * #427: credentials must never be persisted to a run's NDJSON transcript.
 * Value-based redaction scrubs the host's own secret env values; pattern-based
 * redaction catches well-known token shapes from anywhere.
 */
describe('collectSecretValues', () => {
  it('collects values of secret-named vars, skips short and non-secret names', () => {
    const values = collectSecretValues({
      GITHUB_TOKEN: 'gho_averylongtokenvalue',
      AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMIabcdefghij',
      PATH: '/usr/bin:/bin',
      SSH_AUTH_SOCK: '/tmp/ssh-abc/agent.1', // AUTH but allow-listed
      SHORT_TOKEN: 'abc', // too short
    });
    expect(values).toContain('gho_averylongtokenvalue');
    expect(values).toContain('wJalrXUtnFEMIabcdefghij');
    expect(values).not.toContain('/usr/bin:/bin');
    expect(values).not.toContain('/tmp/ssh-abc/agent.1');
    expect(values).not.toContain('abc');
  });

  /** #427 review: the shared SECRET_NAME_RE means a var stripped from the
   *  child env is also collected for redaction — the two used to diverge. */
  it('collects the name shapes agent-env strips, so the lists cannot drift', () => {
    const values = collectSecretValues({
      SIGNING_KEY: 'signingkeyvalue123',
      MY_KEY_MATERIAL: 'keymaterialvalue123',
      SESSION_SECRET: 'sessionsecretvalue123',
      COOKIE_SIGNING: 'cookiesigningvalue123',
    });
    expect(values).toEqual(
      expect.arrayContaining([
        'signingkeyvalue123',
        'keymaterialvalue123',
        'sessionsecretvalue123',
        'cookiesigningvalue123',
      ]),
    );
  });

  it('skips session/desktop bookkeeping whose value is a path, not a credential', () => {
    const values = collectSecretValues({
      SESSION_MANAGER: 'local/host:@/tmp/.ICE-unix/1234',
      XDG_SESSION_TYPE: 'wayland-session-type',
    });
    expect(values).toEqual([]);
  });
});

describe('redactSecrets', () => {
  it.each([
    ['one word', `ghs_${'A1b2'.repeat(9)}`],
    ['an app id and a JWT', `ghs_1234567_${'eyJh'.repeat(6)}.${'eyJp'.repeat(6)}.${'a-b_c'.repeat(9)}`],
  ])('hides a GitHub App token that is %s, also in a push address', (_label, token) => {
    expect(redactSecrets(`GH_TOKEN=${token} https://x-access-token:${token}@github.com/a/b`, []))
      .toBe(`GH_TOKEN=${REDACTED} https://x-access-token:${REDACTED}@github.com/a/b`);
  });

  afterEach(() => clearRuntimeSecrets());

  it('redacts a discovered nonstandard provider name by its exact name', () => {
    registerProviderSecret('provider-value-that-is-long');
    const secrets = collectSecretValues({ CUSTOM_PROVIDER_VAR: 'provider-value-that-is-long' });
    expect(secrets).toContain('provider-value-that-is-long');
    expect(redactSecrets('key=provider-value-that-is-long', secrets)).toBe(`key=${REDACTED}`);
  });

  it('keeps the MCP token protected when provider values fill their separate cache', () => {
    const mcp = 'hsq_mcp_runtime_token_value_1234567890';
    registerRuntimeSecret(mcp);
    for (let i = 0; i < 128; i++) registerProviderSecret(`provider-runtime-value-${String(i).padStart(3, '0')}-long`);
    expect(activeMcpSecretValues()).toContain(mcp);
    expect(redactSecrets(`mcp=${mcp}`, activeMcpSecretValues())).toBe(`mcp=${REDACTED}`);
  });

  it('scrubs concrete host secret values found in text', () => {
    const secrets = collectSecretValues({ GITHUB_TOKEN: 'gho_myrealsecrettoken1234' });
    const out = redactSecrets('run: gh auth uses gho_myrealsecrettoken1234 here', secrets);
    expect(out).not.toContain('gho_myrealsecrettoken1234');
    expect(out).toContain(REDACTED);
  });

  it('scrubs well-known token shapes even without knowing the env', () => {
    const line = [
      'gh: ghp_0123456789abcdefghijABCDEFGHIJ0123',
      'anthropic: sk-ant-api03-abcdefghijklmnopqrstuvwxyz',
      'aws: AKIAIOSFODNN7EXAMPLE',
      'google: AIzaSyA0123456789abcdefghijklmnopqrstuv',
      'mcp: hsq_mcp_0123456789abcdefghijABCDEFGHIJ0123',
    ].join('\n');
    const out = redactSecrets(line, []);
    expect(out).not.toMatch(/ghp_|sk-ant|AKIA|AIza|hsq_mcp_/);
    expect(out.match(new RegExp(REDACTED.replace(/[[\]]/g, '\\$&'), 'g'))?.length).toBe(5);
  });

  it('collects and redacts HSQ_MCP_TOKEN and runtime-registered MCP bearer tokens', () => {
    const envTok = 'custom-static-mcp-secret';
    const runtimeTok = 'runtime-verified-mcp-secret';
    registerRuntimeSecret(runtimeTok);
    const envValues = collectSecretValues({ HSQ_MCP_TOKEN: envTok });
    expect(envValues).toContain(envTok);
    const activeValues = activeMcpSecretValues({ HSQ_MCP_TOKEN: envTok });
    expect(activeValues).toEqual(expect.arrayContaining([envTok, runtimeTok]));
    const scrubbed = redactSecrets(`headers: Bearer ${envTok} and ${runtimeTok}`, activeValues);
    expect(scrubbed).toBe(`headers: Bearer ${REDACTED} and ${REDACTED}`);
  });

  /** The passes run one pattern at a time, in list order; one alternation would choose other spans. */
  it('applies the token patterns one after another, not as one alternation', () => {
    const gh = `ghp_${'a'.repeat(40)}`;
    expect(redactSecrets(`AIzaab${gh}`, [])).toBe(`AIzaab${REDACTED}`);
    expect(redactSecrets(`sk-xxxx${gh}`, [])).toBe(`sk-xxxx${REDACTED}`);
  });

  /** hearsay-tools/squawk#5426: `ask-`, `task-` and `disk-` end in `sk-`; the OpenAI shapes must not match inside a word. */
  it('keeps identifiers whose word ends in sk- intact', () => {
    for (const id of [
      'ask-0b8f1c9e-3a1d-4f5e-9c2b-7d6e5f4a3b21',
      'task-0b8f1c9e-3a1d-4f5e-9c2b-7d6e5f4a3b21',
      'antigravity-ask-call_17972712994380128963',
      '35-task-detail-light-desktop.png',
      'disk-abcdefghijklmnopqrstuvwx',
      'mask-ant-abcdefghijklmnopqrstuvwx',
      String.raw`C:\runs\ask-0b8f1c9e-3a1d-4f5e-9c2b-7d6e5f4a3b21`,
    ]) expect(redactSecrets(id, [])).toBe(id);
  });

  it('still redacts sk- and sk-ant- keys at a token boundary or after an escape', () => {
    const body = 'abcdefghijklmnopqrstuvwx';
    for (const key of [`sk-${body}`, `sk-proj-${body}`, `sk-ant-api03-${body}`]) {
      for (const [before, after] of [
        ['', ''], ['Authorization: Bearer ', ''], ['OPENAI_API_KEY=', ''], ['{"key":"', '"}'],
        ['x-', ''], ['key_', ''], ['line\\n', ''], ['q%3D', ''], ['q%22', ''],
        ['line\\t', ''], ['q\\u0020', ''], ['q\\u003D', ''], ['q\\x3D', ''],
      ] as const) {
        expect(redactSecrets(`${before}${key}${after}`, [])).toBe(`${before}${REDACTED}${after}`);
      }
    }
  });

  describe('the secrets of a GitHub App', () => {
    const lines = ['MIIEpAIBAAKCAQEA0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKL', 'Zm9vYmFyMDEyMzQ1Njc4OWFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6QUJD+/', 'c2hvcnQ='];
    const header = Buffer.from('{"alg":"RS256","typ":"JWT"}').toString('base64url');
    const pemKey = (end: string, kind = 'RSA ') => [`-----BEGIN ${kind}PRIVATE KEY-----`, ...lines, `-----END ${kind}PRIVATE KEY-----`].join(end);

    it.each([['line ends', '\n'], ['Windows line ends', '\r\n'], ['JSON text', String.raw`\n`], ['JSON text in JSON text', String.raw`\\n`], ['spaces', ' ']])('are redacted: a key with %s', (_form, end) => {
      expect(redactSecrets(`before ${pemKey(end)} after`, [])).toBe(`before ${REDACTED} after`);
      expect(redactSecrets(pemKey(end, ''), [])).toBe(REDACTED);
      expect(redactSecrets(pemKey(end).slice(0, 120), [])).toBe(REDACTED);
    });

    it('are redacted: a JWT, and not its header alone, nor text about keys', () => {
      const jwt = `${header}.${'a'.repeat(60)}.${'b-_'.repeat(114)}`;
      expect(redactSecrets(`Authorization: Bearer ${jwt}`, [])).toBe(`Authorization: Bearer ${REDACTED}`);
      for (const text of [`${header}.x.y`, '-----BEGIN PUBLIC KEY-----\nMIIB', 'a file with BEGIN PRIVATE KEY in it']) expect(redactSecrets(text, [])).toBe(text);
      expect(redactSecrets('`-----BEGIN PRIVATE KEY-----` starts it', [])).toBe(`\`${REDACTED}\` starts it`);
    });

    it('are looked for in linear time', () => {
      const begin = '-----BEGIN RSA PRIVATE KEY-----';
      const size = 1_000_000;
      const hostile = [begin.repeat(size / begin.length), begin + '\\'.repeat(size), begin + '\n'.repeat(size), begin + 'A'.repeat(size), begin + '\nAAAAAAAAAAAAAAAA'.repeat(size / 17),
        `${begin}\n-----END ${'A '.repeat(size / 2)}`, `${header}.`.repeat(size / 40), `${header}.${'a'.repeat(size)}`];
      const start = performance.now();
      for (const text of hostile) redactSecrets(text, []);
      // Quadratic time for a million characters is many minutes, so a slow runner does not come near this limit.
      expect(performance.now() - start).toBeLessThan(20_000);
    });
  });

  it('leaves non-secret text untouched', () => {
    expect(redactSecrets('the quick brown fox', [])).toBe('the quick brown fox');
  });

  /**
   * #427 review: the old 8-char floor mangled ordinary output — a dev box with
   * `POSTGRES_PASSWORD=postgres` turned `apt install postgresql-16` into
   * `apt install [REDACTED]ql-16`. Short dictionary words are not redactable.
   */
  it('does not redact short dictionary-word "secrets" out of ordinary output', () => {
    const secrets = collectSecretValues({ POSTGRES_PASSWORD: 'postgres', DB_PASSWORD: 'root' });
    expect(secrets).toEqual([]);
    const line = 'apt install postgresql-16 && psql -U postgres -c "select 1"';
    expect(redactSecrets(line, secrets)).toBe(line);
  });

  it('still redacts a real credential value at the raised floor', () => {
    const secrets = collectSecretValues({ POSTGRES_PASSWORD: 'S3cr3t-Pr0d-Passw0rd' });
    const out = redactSecrets('psql://app:S3cr3t-Pr0d-Passw0rd@db/prod', secrets);
    expect(out).not.toContain('S3cr3t-Pr0d-Passw0rd');
    expect(out).toContain(REDACTED);
  });
});

describe('redactDeep', () => {
  it('scrubs string leaves in nested event structures', () => {
    const event = {
      type: 'tool-result',
      result: 'export GITHUB_TOKEN=ghp_0123456789abcdefghijABCDEFGHIJ0123',
      item: { output: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz', nested: [{ text: 'safe' }] },
      seq: 3,
    };
    const out = redactDeep(event, []);
    expect(out.result).not.toContain('ghp_');
    expect((out.item as { output: string }).output).not.toContain('sk-ant');
    expect(out.seq).toBe(3); // non-strings preserved
    expect((out.item as { nested: Array<{ text: string }> }).nested[0]?.text).toBe('safe');
  });
});

it('redacts nonstandard discovered provider variable values', () => {
  const value = 'synthetic-provider-secret-12345';
  const env = { CUSTOM_PROVIDER_VALUE: value };
  const line = `provider=${value}`;
  const unregistered = collectSecretValues(env);
  expect(unregistered).not.toContain(value);
  expect(redactSecrets(line, unregistered)).toBe(line);

  try {
    registerProviderSecret(value);
    const secrets = collectSecretValues(env);
    expect(secrets).toContain(value);
    expect(redactSecrets(line, secrets)).toBe(`provider=${REDACTED}`);
  } finally {
    clearRuntimeSecrets();
  }
});
