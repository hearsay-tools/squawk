import { BUILT_IN_RUNNER_IDS } from './built-in-runner-ids.testkit.ts';
import './register-all-runners.testkit.ts';
import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildChildEnv, buildCommandEnv, withoutHomeEnv, looksSecret, unsetEnvKey } from './agent-env.ts';
import { registerTrustedAccountEnv } from './provider-key-names.ts';
import { clearRuntimeSecrets, collectSecretValues, redactSecrets, REDACTED } from './secret-redaction.ts';

// The cases build child envs for several runners and the legacy id; each reads its allow-list prefixes from the registry.
/**
 * #427: the spawned backend must NOT inherit the full host environment. It
 * gets a curated allowlist — safe shell/toolchain vars + the backend's own
 * auth + gh + Squawk's `HSQ_*` — and nothing else.
 */
describe('buildChildEnv — delegation session isolation', () => {
  for (const backend of [...BUILT_IN_RUNNER_IDS, 'claude-cli'] as const) {
    for (const full of ['0', '1']) {
      it(`${backend} strips inherited delegation authority with HSQ_AGENT_ENV_FULL=${full}, even when passed through`, () => {
        const source = {
          PATH: '/usr/bin', HSQ_TASK_ID: 'parent', HSQ_AGENT_ENV_FULL: full,
          HSQ_ENV_PASSTHROUGH: 'HSQ_DELEGATION_TOKEN,HSQ_DELEGATION_URL',
          HSQ_DELEGATION_TOKEN: 'parent-secret', hsq_delegation_token: 'lower-secret',
          Hsq_Delegation_Token: 'mixed-secret', HSQ_DELEGATION_URL: 'http://127.0.0.1:1234',
          cez_delegation_url: 'http://127.0.0.1:2345', Cez_Delegation_Url: 'http://127.0.0.1:3456',
        };
        const env = buildChildEnv({ backend, source });
        expect(Object.keys(env).filter(name => /^HSQ_DELEGATION_(TOKEN|URL)$/i.test(name))).toEqual([]);
        expect(env.PATH).toBe('/usr/bin');
        expect(env.HSQ_TASK_ID).toBe('parent'); // context is not delegation authority
        expect(source.HSQ_DELEGATION_TOKEN).toBe('parent-secret');
      });

      it(`${backend} merges only controller-generated credentials with HSQ_AGENT_ENV_FULL=${full}`, () => {
        const env = buildChildEnv({ backend, source: {
          HSQ_AGENT_ENV_FULL: full, hsq_delegation_token: 'parent-secret',
          Cez_Delegation_Url: 'http://127.0.0.1:1234',
        }, extraEnv: { HSQ_DELEGATION_TOKEN: 'child-secret', HSQ_DELEGATION_URL: 'http://127.0.0.1:5678' } });
        expect(env.HSQ_DELEGATION_TOKEN).toBe('child-secret');
        expect(env.HSQ_DELEGATION_URL).toBe('http://127.0.0.1:5678');
        expect(env.hsq_delegation_token).toBeUndefined();
        expect(env.Cez_Delegation_Url).toBeUndefined();
      });
    }
  }
});

describe('buildChildEnv — omp credentials', () => {
  const source: NodeJS.ProcessEnv = {
    PATH: '/usr/bin', OMP_LOG_LEVEL: 'info', PI_CODING_AGENT_DIR: '/x', OPENAI_API_KEY: 'k',
    CLAUDE_CONFIG_DIR: '/c', AWS_SECRET_ACCESS_KEY: 's', SOME_UNRELATED_SECRET: 'nope',
  };

  it('omp receives OMP_, PI_ and multi-provider credentials but no CLAUDE_ or AWS_', () => {
    const env = buildChildEnv({ backend: 'omp', source });
    expect(env).toMatchObject({ OMP_LOG_LEVEL: 'info', PI_CODING_AGENT_DIR: '/x', OPENAI_API_KEY: 'k' });
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.SOME_UNRELATED_SECRET).toBeUndefined();
  });

  it('pi still receives no OMP_ variables', () => {
    const env = buildChildEnv({ backend: 'pi', source });
    expect(env.OMP_LOG_LEVEL).toBeUndefined();
    expect(env.PI_CODING_AGENT_DIR).toBe('/x');
  });
});

describe('buildChildEnv — least-privilege child env (#427)', () => {
  const HOST: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/dev',
    LANG: 'en_US.UTF-8',
    TERM: 'xterm',
    SSH_AUTH_SOCK: '/tmp/ssh-abc/agent.1',
    NODE_OPTIONS: '--max-old-space-size=4096',
    CARGO_HOME: '/home/dev/.cargo',
    // Secrets that must be dropped:
    AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
    AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    STRIPE_SECRET_KEY: 'sk_live_supersecretxxxxxxxx',
    NODE_AUTH_TOKEN: 'npm_tokenshouldnotleak',
    RANDOM_PASSWORD: 'hunter2hunter2',
  };

  it('forwards safe base + toolchain vars', () => {
    const env = buildChildEnv({ backend: 'claude', source: HOST });
    expect(env.PATH).toBe('/usr/bin:/bin');
    expect(env.HOME).toBe('/home/dev');
    expect(env.LANG).toBe('en_US.UTF-8');
    expect(env.TERM).toBe('xterm');
    expect(env.SSH_AUTH_SOCK).toBe('/tmp/ssh-abc/agent.1');
    expect(env.NODE_OPTIONS).toBe('--max-old-space-size=4096');
    expect(env.CARGO_HOME).toBe('/home/dev/.cargo');
  });

  it('drops arbitrary host secrets (AWS creds, stripe key, npm token, passwords)', () => {
    const env = buildChildEnv({ backend: 'claude', source: HOST });
    // No Bedrock/Vertex toggle here, so the AWS creds are not auth the backend
    // needs — the default direct-API posture drops them (see the toggle tests).
    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.STRIPE_SECRET_KEY).toBeUndefined();
    expect(env.NODE_AUTH_TOKEN).toBeUndefined(); // secret name beats NODE_ prefix
    expect(env.RANDOM_PASSWORD).toBeUndefined();
  });

  it('forwards the backend auth it genuinely needs, but not another backend’s', () => {
    const src = { ...HOST, ANTHROPIC_API_KEY: 'sk-ant-xyz', OPENAI_API_KEY: 'sk-openai-xyz' };
    const claude = buildChildEnv({ backend: 'claude', source: src });
    expect(claude.ANTHROPIC_API_KEY).toBe('sk-ant-xyz');
    expect(claude.OPENAI_API_KEY).toBeUndefined();

    const codex = buildChildEnv({ backend: 'codex', source: src });
    expect(codex.OPENAI_API_KEY).toBe('sk-openai-xyz');
    expect(codex.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('keeps GITHUB_TOKEN for the gh handoff and the HSQ_* namespace', () => {
    const src = {
      ...HOST,
      GITHUB_TOKEN: 'gho_token',
      HSQ_DRY_RUN: '1',
      HSQ_MOCK_ARGS_FILE: '/tmp/args',
    };
    const env = buildChildEnv({ backend: 'claude', source: src });
    expect(env.GITHUB_TOKEN).toBe('gho_token');
    expect(env.HSQ_DRY_RUN).toBe('1');
    expect(env.HSQ_MOCK_ARGS_FILE).toBe('/tmp/args');
  });

  it('applies extraEnv (spec.env) last so per-run vars always win', () => {
    const env = buildChildEnv({
      backend: 'claude',
      source: { ...HOST, PATH: '/host' },
      extraEnv: { HSQ_TASK_DIR: '/runs/x-notes', PATH: '/override' },
    });
    expect(env.HSQ_TASK_DIR).toBe('/runs/x-notes');
    expect(env.PATH).toBe('/override');
  });

  it.each(['', '1'])('does not pass on the notes folder of the task that started this process (full env: %j)', full => {
    const env = buildChildEnv({ backend: 'claude', source: { ...HOST, HSQ_AGENT_ENV_FULL: full, HSQ_TASK_DIR: '/runs/parent-notes' } });
    expect(env.HSQ_TASK_DIR).toBeUndefined();
  });

  it.each(['', '1'])('removes an inherited sign of an Agents login, and keeps the one of the session (full=%s)', full => {
    const source = { ...HOST, HSQ_AGENT_ENV_FULL: full, HSQ_ENV_PASSTHROUGH: 'HSQ_AGENTS_LOGIN', HSQ_AGENTS_LOGIN: 'inherited' };
    expect(buildChildEnv({ backend: 'codex', source })).not.toHaveProperty('HSQ_AGENTS_LOGIN');
    expect(buildChildEnv({ backend: 'codex', source, extraEnv: { HSQ_AGENTS_LOGIN: '1' } }).HSQ_AGENTS_LOGIN).toBe('1');
  });

  /**
   * #785: the run's own temp directory is delivered as `extraEnv`, and it only
   * works if it genuinely REPLACES the host's. The host copy must be gone, not
   * merely shadowed — env names are matched case-insensitively (and Windows
   * treats them that way), so a surviving `Temp`/`Tmp` beside our `TEMP`/`TMP`
   * would hand the backend the exhausted host directory under another spelling.
   */
  describe('per-run temp directory replaces the host’s (#785)', () => {
    it('overrides all three spellings when the host set all three', () => {
      const env = buildChildEnv({
        backend: 'claude',
        source: { ...HOST, TMPDIR: '/tmp', TEMP: '/tmp', TMP: '/tmp' },
        extraEnv: { TMPDIR: '/data/tmp/run-1', TEMP: '/data/tmp/run-1', TMP: '/data/tmp/run-1' },
      });
      expect(env.TMPDIR).toBe('/data/tmp/run-1');
      expect(env.TEMP).toBe('/data/tmp/run-1');
      expect(env.TMP).toBe('/data/tmp/run-1');
    });

    it('leaves no host-cased duplicate pointing back at the shared directory', () => {
      const env = buildChildEnv({
        backend: 'claude',
        source: { ...HOST, Temp: 'C:\\Windows\\Temp', Tmp: 'C:\\Windows\\Temp' },
        extraEnv: { TMPDIR: 'D:\\run-1', TEMP: 'D:\\run-1', TMP: 'D:\\run-1' },
      });
      const tempish = Object.entries(env).filter(([k]) => /^(tmpdir|temp|tmp)$/i.test(k));
      expect(tempish.map(([, v]) => v)).toEqual(['D:\\run-1', 'D:\\run-1', 'D:\\run-1']);
    });

    it('the host value still comes through when the run overrides nothing', () => {
      const env = buildChildEnv({ backend: 'claude', source: { ...HOST, TMPDIR: '/tmp' } });
      expect(env.TMPDIR).toBe('/tmp');
    });

    it('the escape hatch does not resurrect the host value either', () => {
      const env = buildChildEnv({
        backend: 'claude',
        source: { ...HOST, HSQ_AGENT_ENV_FULL: '1', Temp: 'C:\\Windows\\Temp' },
        extraEnv: { TEMP: 'D:\\run-1' },
      });
      expect(env.Temp).toBeUndefined();
      expect(env.TEMP).toBe('D:\\run-1');
    });
  });

  it('opt-in HSQ_ENV_PASSTHROUGH forwards named extras', () => {
    const src = { ...HOST, MY_TOOLCHAIN_DIR: '/opt/tc', HSQ_ENV_PASSTHROUGH: 'MY_TOOLCHAIN_DIR' };
    const env = buildChildEnv({ backend: 'claude', source: src });
    expect(env.MY_TOOLCHAIN_DIR).toBe('/opt/tc');
  });

  it('opt-in HSQ_AGENT_ENV_FULL=1 restores legacy full inheritance (escape hatch)', () => {
    const src = { ...HOST, HSQ_AGENT_ENV_FULL: '1' };
    const env = buildChildEnv({ backend: 'claude', source: src });
    expect(env.AWS_SECRET_ACCESS_KEY).toBe(HOST.AWS_SECRET_ACCESS_KEY);
  });

  /**
   * #456 review: the hatch parsed with an exact `=== '1'` while the
   * Bedrock/Vertex toggles beside it used `isTruthy`, so `=true` silently did
   * nothing. One parser, one answer — and the off/absent spellings must still
   * mean "stay hardened", since this hatch fails OPEN.
   */
  it.each(['1', 'true', 'yes'])('HSQ_AGENT_ENV_FULL=%s enables the hatch', (value) => {
    const env = buildChildEnv({ backend: 'claude', source: { ...HOST, HSQ_AGENT_ENV_FULL: value } });
    expect(env.AWS_SECRET_ACCESS_KEY).toBe(HOST.AWS_SECRET_ACCESS_KEY);
  });

  it.each(['0', 'false', ''])('HSQ_AGENT_ENV_FULL=%s stays hardened', (value) => {
    const env = buildChildEnv({ backend: 'claude', source: { ...HOST, HSQ_AGENT_ENV_FULL: value } });
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });
});

/**
 * #427 review (BLOCKER): Windows spells its essentials `Path`, `SystemRoot`,
 * `ComSpec`, `windir` and has no `HOME`. Exact-case matching dropped every one
 * of them, so the child env had no PATH and the backend binary could not be
 * resolved — every run on win32 broke. Matching is case-insensitive; the
 * original spelling must survive, because Windows tooling reads `Path`.
 */
describe('buildChildEnv — Windows-shaped env (#427 review)', () => {
  const WIN: NodeJS.ProcessEnv = {
    Path: 'C:\\Windows\\system32;C:\\Program Files\\nodejs',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    SystemRoot: 'C:\\Windows',
    SystemDrive: 'C:',
    ComSpec: 'C:\\Windows\\system32\\cmd.exe',
    windir: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\dev',
    APPDATA: 'C:\\Users\\dev\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
    TEMP: 'C:\\Users\\dev\\AppData\\Local\\Temp',
    TMP: 'C:\\Users\\dev\\AppData\\Local\\Temp',
    ProgramFiles: 'C:\\Program Files',
    // No HOME on Windows.
  };

  it('keeps the vars a spawned binary needs, under their original casing', () => {
    const env = buildChildEnv({ backend: 'claude', source: WIN });
    expect(env.Path).toBe('C:\\Windows\\system32;C:\\Program Files\\nodejs');
    expect(env.SystemRoot).toBe('C:\\Windows');
    expect(env.ComSpec).toBe('C:\\Windows\\system32\\cmd.exe');
    expect(env.windir).toBe('C:\\Windows');
    expect(env.USERPROFILE).toBe('C:\\Users\\dev');
    expect(env.APPDATA).toBe('C:\\Users\\dev\\AppData\\Roaming');
    expect(env.LOCALAPPDATA).toBe('C:\\Users\\dev\\AppData\\Local');
    expect(env.PATHEXT).toBe('.COM;.EXE;.BAT;.CMD');
    expect(env.SystemDrive).toBe('C:');
    expect(env.ProgramFiles).toBe('C:\\Program Files');
    expect(env.TEMP).toBe('C:\\Users\\dev\\AppData\\Local\\Temp');
    // The key is NOT normalized: an upper-cased `PATH` would be a second,
    // unrelated var to Windows tooling that reads `Path`.
    expect(Object.keys(env)).toContain('Path');
    expect(Object.keys(env)).not.toContain('PATH');
  });

  it('still drops secrets whatever their casing', () => {
    const env = buildChildEnv({
      backend: 'claude',
      source: { ...WIN, Node_Auth_Token: 'npm_shouldnotleak', Stripe_Secret_Key: 'sk_live_x' },
    });
    expect(env.Node_Auth_Token).toBeUndefined(); // secret name beats the NODE_ prefix
    expect(env.Stripe_Secret_Key).toBeUndefined();
  });

  it('honors lower-cased proxy vars and HSQ_* / passthrough case-insensitively', () => {
    const env = buildChildEnv({
      backend: 'claude',
      source: { ...WIN, http_proxy: 'http://p:3128', HSQ_ENV_PASSTHROUGH: 'my_tool_dir', my_tool_dir: 'C:\\tc' },
    });
    expect(env.http_proxy).toBe('http://p:3128');
    expect(env.my_tool_dir).toBe('C:\\tc');
  });
});

/**
 * #427 review (MAJOR): `CLAUDE_CODE_USE_BEDROCK` / `_USE_VERTEX` ride in on the
 * `CLAUDE_` prefix. Forwarding the toggle while dropping the credentials it
 * switches the SDK over to is a hard auth failure, so each toggle unlocks its
 * own creds — and only while it is on.
 */
describe('buildChildEnv — Bedrock/Vertex toggles (#427 review)', () => {
  const AWS = {
    AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
    AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    AWS_SESSION_TOKEN: 'FwoGZXIvYXdzEExample',
    AWS_REGION: 'us-east-1',
    AWS_DEFAULT_REGION: 'us-east-1',
    AWS_PROFILE: 'dev',
    AWS_BEARER_TOKEN_BEDROCK: 'bedrock-bearer-xyz',
  };
  const GCP = {
    GOOGLE_APPLICATION_CREDENTIALS: '/home/dev/gcp.json',
    CLOUD_ML_REGION: 'us-east5',
    ANTHROPIC_VERTEX_PROJECT_ID: 'my-project',
    GOOGLE_CLOUD_PROJECT: 'my-project',
  };

  it('CLAUDE_CODE_USE_BEDROCK=1 forwards the toggle AND the AWS creds it needs', () => {
    const env = buildChildEnv({
      backend: 'claude',
      source: { PATH: '/usr/bin', CLAUDE_CODE_USE_BEDROCK: '1', ...AWS },
    });
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBe('1');
    for (const [k, v] of Object.entries(AWS)) expect(env[k]).toBe(v);
  });

  it('without the toggle the same AWS creds are dropped (least-privilege default)', () => {
    const env = buildChildEnv({ backend: 'claude', source: { PATH: '/usr/bin', ...AWS } });
    for (const k of Object.keys(AWS)) expect(env[k]).toBeUndefined();
  });

  it('CLAUDE_CODE_USE_BEDROCK=0 is not a toggle — creds stay dropped', () => {
    const env = buildChildEnv({
      backend: 'claude',
      source: { PATH: '/usr/bin', CLAUDE_CODE_USE_BEDROCK: '0', ...AWS },
    });
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });

  it('CLAUDE_CODE_USE_VERTEX=1 forwards the GCP config it needs, but not AWS', () => {
    const env = buildChildEnv({
      backend: 'claude',
      source: { PATH: '/usr/bin', CLAUDE_CODE_USE_VERTEX: 'true', ...GCP, ...AWS },
    });
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBe('/home/dev/gcp.json');
    expect(env.CLOUD_ML_REGION).toBe('us-east5');
    expect(env.ANTHROPIC_VERTEX_PROJECT_ID).toBe('my-project');
    expect(env.GOOGLE_CLOUD_PROJECT).toBe('my-project');
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined(); // vertex ≠ bedrock
  });

  it('a backend that never sees the toggle never gets the creds either', () => {
    const env = buildChildEnv({
      backend: 'codex',
      source: { PATH: '/usr/bin', CLAUDE_CODE_USE_BEDROCK: '1', ...AWS },
    });
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });
});

/**
 * Agent accounts (spec 2026-07-29-agent-profiles) reach the child through `extraEnv`, which is
 * applied AFTER the allowlist and so bypasses it. That makes `profileEnv` the only gatekeeper —
 * these pin the two properties the rest of the design leans on.
 */
describe('agent-profile config dirs reach the child', () => {
  it('CLAUDE_CONFIG_DIR survives for claude, and via the host allowlist too', () => {
    expect(
      buildChildEnv({
        backend: 'claude',
        extraEnv: { CLAUDE_CONFIG_DIR: '/home/u/.claude-klaudiusz' },
        source: { PATH: '/usr/bin' },
      }).CLAUDE_CONFIG_DIR,
    ).toBe('/home/u/.claude-klaudiusz');
    // The `CLAUDE_` prefix means a host-level override also rides in, which is what makes it the
    // DEFAULT profile's dir rather than something Squawk has to re-export.
    expect(
      buildChildEnv({
        backend: 'claude',
        source: { PATH: '/usr/bin', CLAUDE_CONFIG_DIR: '/home/u/.claude-host' },
      }).CLAUDE_CONFIG_DIR,
    ).toBe('/home/u/.claude-host');
  });

  it('CODEX_HOME survives for codex', () => {
    expect(
      buildChildEnv({
        backend: 'codex',
        extraEnv: { CODEX_HOME: '/home/u/.codex-klaudiusz' },
        source: { PATH: '/usr/bin' },
      }).CODEX_HOME,
    ).toBe('/home/u/.codex-klaudiusz');
  });

  it('the per-run account still wins under the HSQ_AGENT_ENV_FULL escape hatch', () => {
    // The hatch restores full inheritance, but `extraEnv` is applied last there too — otherwise
    // a host-level CLAUDE_CONFIG_DIR would silently outrank the account the user picked.
    const env = buildChildEnv({
      backend: 'claude',
      extraEnv: { CLAUDE_CONFIG_DIR: '/home/u/.claude-klaudiusz' },
      source: { PATH: '/usr/bin', HSQ_AGENT_ENV_FULL: '1', CLAUDE_CONFIG_DIR: '/home/u/.claude' },
    });
    expect(env.CLAUDE_CONFIG_DIR).toBe('/home/u/.claude-klaudiusz');
  });
});

describe('unsetEnvKey', () => {
  it.each(['0', '1'])('removes a variable of the host and of the overlay, in any spelling (HSQ_AGENT_ENV_FULL=%s)', full => {
    const env = buildChildEnv({
      backend: 'claude',
      source: { PATH: '/usr/bin', Gh_Host: 'host', GH_TOKEN: 'kept', HSQ_AGENT_ENV_FULL: full },
      extraEnv: { [unsetEnvKey('GH_HOST')]: '', [unsetEnvKey('GIT_AUTHOR_NAME')]: '', GIT_AUTHOR_NAME: 'overlay' },
    });
    expect(env).toMatchObject({ PATH: '/usr/bin', GH_TOKEN: 'kept' });
    expect(Object.keys(env).filter(name => /^-|gh_host|author/i.test(name))).toEqual([]);
  });
});

describe('buildCommandEnv — a host command no backend runs (#781 dev servers)', () => {
  const source = {
    PATH: '/usr/bin',
    HOME: '/home/u',
    NODE_ENV: 'development',
    GITHUB_TOKEN: 'ghp_x',
    GH_TOKEN: 'gho_x',
    ANTHROPIC_API_KEY: 'sk-ant',
    OPENAI_API_KEY: 'sk-oa',
    CLAUDE_CODE_USE_BEDROCK: '1',
    AWS_SECRET_ACCESS_KEY: 'aws',
    STRIPE_SECRET_KEY: 'sk_live',
    HSQ_PREVIEW: '1',
    HSQ_TOOL_TOKEN: 'tool',
    HSQ_TOOL_SOCKET: '/tmp/s',
    CEZ_TOOL_CLIENT: 'file:///parent/client.js',
    HSQ_TOOL_CLIENT: 'file:///parent/client.js',
    HSQ_DELEGATION_TOKEN: 'del',
    HSQ_DELEGATION_URL: 'http://x',
  };

  it('keeps the base allowlist and drops every backend and gh credential', () => {
    const env = buildCommandEnv({ source });
    expect(env).toMatchObject({ PATH: '/usr/bin', HOME: '/home/u', NODE_ENV: 'development', HSQ_PREVIEW: '1' });
    for (const name of ['GITHUB_TOKEN', 'GH_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'AWS_SECRET_ACCESS_KEY', 'STRIPE_SECRET_KEY']) {
      expect(env[name], name).toBeUndefined();
    }
  });

  it('drops secret-shaped HSQ_ variables by default and keeps the plain ones', () => {
    const env = buildCommandEnv({ source: { ...source, HSQ_PRIVATE_TOKEN: 'tok', HSQ_DEPLOY_SECRET: 's', HSQ_DRY_RUN: '1' } });
    expect(env.HSQ_PRIVATE_TOKEN).toBeUndefined();
    expect(env.HSQ_DEPLOY_SECRET).toBeUndefined();
    expect(env).toMatchObject({ HSQ_DRY_RUN: '1', HSQ_PREVIEW: '1' });
    // An explicit passthrough still forwards one the owner names.
    expect(buildCommandEnv({ source: { ...source, HSQ_PRIVATE_TOKEN: 'tok', HSQ_ENV_PASSTHROUGH: 'HSQ_PRIVATE_TOKEN' } }).HSQ_PRIVATE_TOKEN).toBe('tok');
  });

  it('never forwards session authority, whatever the escape hatches say', () => {
    for (const extra of [{ HSQ_ENV_PASSTHROUGH: 'HSQ_TOOL_TOKEN,CEZ_TOOL_CLIENT,HSQ_TOOL_CLIENT,HSQ_DELEGATION_TOKEN' }, { HSQ_AGENT_ENV_FULL: '1' }]) {
      const env = buildCommandEnv({ source: { ...source, ...extra } });
      for (const name of ['HSQ_TOOL_TOKEN', 'HSQ_TOOL_SOCKET', 'CEZ_TOOL_CLIENT', 'HSQ_TOOL_CLIENT', 'HSQ_DELEGATION_TOKEN', 'HSQ_DELEGATION_URL']) expect(env[name], name).toBeUndefined();
    }
    const childWithoutExtra = buildChildEnv({ backend: 'claude', source: { ...source, HSQ_AGENT_ENV_FULL: '1' } });
    expect(childWithoutExtra.CEZ_TOOL_CLIENT).toBeUndefined();
    expect(childWithoutExtra.HSQ_TOOL_CLIENT).toBeUndefined();
    const childWithExtra = buildChildEnv({ backend: 'claude', source, extraEnv: { HSQ_TOOL_CLIENT: 'file:///child/client.js', CEZ_TOOL_CLIENT: 'file:///child/client.js' } });
    expect(childWithExtra.HSQ_TOOL_CLIENT).toBe('file:///child/client.js');
    expect(childWithExtra.CEZ_TOOL_CLIENT).toBeUndefined();
  });

  it('honors HSQ_ENV_PASSTHROUGH and the HSQ_AGENT_ENV_FULL escape hatch', () => {
    expect(buildCommandEnv({ source: { ...source, HSQ_ENV_PASSTHROUGH: 'GITHUB_TOKEN' } }).GITHUB_TOKEN).toBe('ghp_x');
    expect(buildCommandEnv({ source: { ...source, HSQ_AGENT_ENV_FULL: '1' } }).STRIPE_SECRET_KEY).toBe('sk_live');
  });
});

describe('looksSecret', () => {
  it('flags credential-shaped names', () => {
    for (const n of ['GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'FOO_API_KEY', 'DB_PASSWORD', 'NODE_AUTH_TOKEN']) {
      expect(looksSecret(n)).toBe(true);
    }
  });
  it('does not flag ordinary names', () => {
    for (const n of ['PATH', 'HOME', 'NODE_OPTIONS', 'CARGO_HOME', 'LANG']) {
      expect(looksSecret(n)).toBe(false);
    }
  });
});

describe('cockpit home isolation (hearsay-tools/cezarion#2779)', () => {
  for (const full of ['0', '1']) {
    const source = {
      CEZ_HOME: '/live/home', cez_home: '/live/lower', Cez_Home: '/live/mixed',
      HSQ_HOME: '/live/split', hsq_home: '/live/split-lower', Hsq_Home: '/live/split-mixed',
      HSQ_AGENT_ENV_FULL: full, HSQ_ENV_PASSTHROUGH: 'CEZ_HOME,CUSTOM_VALUE',
      CUSTOM_VALUE: 'preserved', PATH: '/bin', HSQ_TASK_ID: 'task',
    };
    for (const backend of BUILT_IN_RUNNER_IDS) {
      it(`${backend} removes every home spelling in full-env=${full}, including per-run env`, () => {
        const env = buildChildEnv({ backend, source, extraEnv: { CEZ_HOME: '/extra/home', HSQ_HOME: '/extra/split', HSQ_PROJECT_ID: 'project' } });
        expect(Object.keys(env).filter(name => ['CEZ_HOME', 'HSQ_HOME'].includes(name.toUpperCase()))).toEqual([]);
        expect(env).toMatchObject({ PATH: '/bin', CUSTOM_VALUE: 'preserved', HSQ_PROJECT_ID: 'project' });
        expect(source.CEZ_HOME).toBe('/live/home');
      });
    }
    it(`preview commands remove home in full-env=${full}`, () => {
      expect(buildCommandEnv({ source, extraEnv: { CEZ_HOME: '/extra/home', HSQ_HOME: '/extra/split' } })).toEqual({
        HSQ_AGENT_ENV_FULL: full, HSQ_ENV_PASSTHROUGH: 'CEZ_HOME,CUSTOM_VALUE',
        CUSTOM_VALUE: 'preserved', PATH: '/bin', HSQ_TASK_ID: 'task',
      });
    });
    it(`host env stripping preserves every unrelated value in full-env=${full}`, () => {
      expect(withoutHomeEnv({ ...source, SECRET: 'keep', EMPTY: '', UNSET: undefined })).toEqual({
        HSQ_AGENT_ENV_FULL: full, HSQ_ENV_PASSTHROUGH: 'CEZ_HOME,CUSTOM_VALUE',
        CUSTOM_VALUE: 'preserved', PATH: '/bin', HSQ_TASK_ID: 'task', SECRET: 'keep', EMPTY: '', UNSET: undefined,
      });
    });
  }
});

// Layout values belong to the operator's toolchain and must survive cockpit-home isolation.
it.each(BUILT_IN_RUNNER_IDS)('%s preserves all layout env values while stripping explicit home passthrough', backend => {
  const layoutEnv = { XDG_CONFIG_HOME: '/config', XDG_STATE_HOME: '/state', XDG_DATA_HOME: '/data',
    XDG_CACHE_HOME: '/cache', XDG_RUNTIME_DIR: '/run', TMPDIR: '/tmp/operator', APPDATA: 'D:\\Roaming', LOCALAPPDATA: 'D:\\Local' };
  const source = { ...layoutEnv, CEZ_HOME: '/live', HSQ_HOME: '/split', HSQ_ENV_PASSTHROUGH: 'HSQ_HOME,CEZ_HOME' };
  for (const env of [buildChildEnv({ backend, source }), buildCommandEnv({ source })]) {
    expect(env).toMatchObject(layoutEnv);
    expect(env.CEZ_HOME).toBeUndefined();
    expect(env.HSQ_HOME).toBeUndefined();
  }
});

describe('MCP bearer token env isolation (hearsay-tools/squawk#4402)', () => {
  for (const fullFlag of ['0', '1']) {
    it(`strips HSQ_MCP_TOKEN and CEZ_MCP_TOKEN from child and preview envs under HSQ_AGENT_ENV_FULL=${fullFlag}`, () => {
      const source = {
        PATH: '/bin',
        HSQ_MCP_TOKEN: 'hsq_mcp_secret_token_value_1234567890',
        CEZ_MCP_TOKEN: 'hsq_mcp_legacy_token_value_1234567890',
        hsq_mcp_token: 'hsq_mcp_lower_token_value_1234567890',
        HSQ_AGENT_ENV_FULL: fullFlag,
        HSQ_ENV_PASSTHROUGH: 'HSQ_MCP_TOKEN,CEZ_MCP_TOKEN',
      };
      for (const backend of BUILT_IN_RUNNER_IDS) {
        const child = buildChildEnv({ backend, source });
        expect(Object.keys(child).filter((k) => ['HSQ_MCP_TOKEN', 'CEZ_MCP_TOKEN'].includes(k.toUpperCase()))).toEqual([]);
      }
      const cmd = buildCommandEnv({ source });
      expect(Object.keys(cmd).filter((k) => ['HSQ_MCP_TOKEN', 'CEZ_MCP_TOKEN'].includes(k.toUpperCase()))).toEqual([]);
    });
  }
});


describe('selected provider credentials and certificate paths', () => {
  const roots: string[] = [];
  afterEach(() => { clearRuntimeSecrets(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  it('forwards exact certificate names to runners and commands, but not near matches', () => {
    const source = {
      PATH: '/bin', SSL_CERT_FILE: '/cert.pem', SSL_CERT_DIR: '/certs', REQUESTS_CA_BUNDLE: '/requests.pem',
      CURL_CA_BUNDLE: '/curl.pem', GIT_SSL_CAINFO: '/git.pem', SSL_CERT_FILES: '/wrong', CURL_CA_BUNDLES: '/wrong',
    };
    for (const env of [buildChildEnv({ backend: 'codex', source }), buildCommandEnv({ source })]) {
      expect(env).toMatchObject({ SSL_CERT_FILE: '/cert.pem', SSL_CERT_DIR: '/certs', REQUESTS_CA_BUNDLE: '/requests.pem', CURL_CA_BUNDLE: '/curl.pem', GIT_SSL_CAINFO: '/git.pem' });
      expect(env.SSL_CERT_FILES).toBeUndefined();
      expect(env.CURL_CA_BUNDLES).toBeUndefined();
    }
  });

  it.each(['0', '1'])('redacts final provider values with HSQ_AGENT_ENV_FULL=%s', full => {
    const home = mkdtempSync(join(tmpdir(), 'cez-provider-redact-')); roots.push(home);
    writeFileSync(join(home, 'config.toml'), '[model_providers.custom]\nenv_key = "CUSTOM_PROVIDER_VAR"\n');
    const source = { HSQ_AGENT_ENV_FULL: full, CUSTOM_PROVIDER_VAR: 'synthetic-host-value' };
    const overlay = {};
    registerTrustedAccountEnv(overlay, 'codex', home);
    for (const extraEnv of [overlay, { ...overlay, CUSTOM_PROVIDER_VAR: 'synthetic-overlay-value' }]) {
      const env = buildChildEnv({ backend: 'codex', source, extraEnv });
      expect(redactSecrets(env.CUSTOM_PROVIDER_VAR!, collectSecretValues({}))).toBe(REDACTED);
      expect(Object.getOwnPropertySymbols(env)).toEqual([]);
    }
  });

  it('discovers only the selected account provider key names and never project config', () => {
    const root = mkdtempSync(join(tmpdir(), 'cez-provider-env-')); roots.push(root);
    const codex = join(root, 'codex'); mkdirSync(codex); writeFileSync(join(codex, 'config.toml'), '[model_providers.custom]\nenv_key = "CUSTOM_PROVIDER_VAR"\n');
    const project = join(root, 'project'); mkdirSync(join(project, '.codex'), { recursive: true }); writeFileSync(join(project, '.codex', 'config.toml'), '[model_providers.project]\nenv_key = "PROJECT_ONLY_KEY"\n');
    const source = { PATH: '/bin', HOME: root, CODEX_HOME: codex, CUSTOM_PROVIDER_VAR: 'synthetic', PROJECT_ONLY_KEY: 'project-secret' };
    const overlay = { PATH: '/bin', CODEX_HOME: codex }; registerTrustedAccountEnv(overlay, 'codex', codex);
    const env = buildChildEnv({ backend: 'codex', source, extraEnv: overlay });
    expect(env.CUSTOM_PROVIDER_VAR).toBe('synthetic');
    expect(env.PROJECT_ONLY_KEY).toBeUndefined();
  });

  it('discovers pi, omp and OpenCode provider key declarations from the selected account home', () => {
    const root = mkdtempSync(join(tmpdir(), 'cez-provider-env-')); roots.push(root);
    const pi = join(root, 'pi'); mkdirSync(pi); writeFileSync(join(pi, 'models.json'), '{"providers":{"custom":{"apiKey":"CUSTOM_PI_PROVIDER"}}}');
    const omp = join(root, 'omp'); mkdirSync(omp); writeFileSync(join(omp, 'models.yml'), 'providers:\n  custom:\n    apiKey: CUSTOM_OMP_PROVIDER\n');
    const oc = join(root, 'oc'); mkdirSync(oc); writeFileSync(join(oc, 'opencode.jsonc'), '{"provider":{"custom":{"options":{"apiKey":"{env:CUSTOM_OPENCODE_PROVIDER}","note":"comma,} stays"}}}}');
    // A literal can be a valid variable name, but only {env:...} grants access.
    writeFileSync(join(oc, 'opencode.json'), JSON.stringify({ provider: {
      selected: { options: { apiKey: '{env:CUSTOM_JSON_PROVIDER}' } },
      wrong: { options: { apiKey: 'CUSTOM_LITERAL_PROVIDER' } },
    } }));
    const source = {
      PATH: '/bin', CUSTOM_PI_PROVIDER: 'pi-provider-value-long', CUSTOM_OMP_PROVIDER: 'omp-provider-value-long',
      CUSTOM_OPENCODE_PROVIDER: 'opencode-provider-value-long', CUSTOM_JSON_PROVIDER: 'json-provider-value-long',
      CUSTOM_LITERAL_PROVIDER: 'literal-provider-value-long',
    };
    const piOverlay = { PI_CODING_AGENT_DIR: pi };
    const ompOverlay = { PI_CODING_AGENT_DIR: omp };
    const ocOverlay = { XDG_CONFIG_HOME: oc };
    registerTrustedAccountEnv(piOverlay, 'pi', pi);
    registerTrustedAccountEnv(ompOverlay, 'omp', omp);
    registerTrustedAccountEnv(ocOverlay, 'opencode', oc);

    const piEnv = buildChildEnv({ backend: 'pi', source, extraEnv: piOverlay });
    expect(piEnv.CUSTOM_PI_PROVIDER).toBe('pi-provider-value-long');
    expect(piEnv.CUSTOM_OMP_PROVIDER).toBeUndefined();
    expect(buildChildEnv({ backend: 'omp', source, extraEnv: ompOverlay }).CUSTOM_OMP_PROVIDER).toBe('omp-provider-value-long');
    expect(buildChildEnv({ backend: 'pi', source, extraEnv: ompOverlay }).CUSTOM_OMP_PROVIDER).toBeUndefined();

    const opencodeEnv = buildChildEnv({ backend: 'opencode', source, extraEnv: ocOverlay });
    expect(opencodeEnv.CUSTOM_OPENCODE_PROVIDER).toBe('opencode-provider-value-long');
    expect(opencodeEnv.CUSTOM_JSON_PROVIDER).toBe('json-provider-value-long');
    expect(opencodeEnv.CUSTOM_LITERAL_PROVIDER).toBeUndefined();
    const redacted = redactSecrets(`provider=${opencodeEnv.CUSTOM_OPENCODE_PROVIDER}`, collectSecretValues(opencodeEnv));
    expect(redacted).toBe(`provider=${REDACTED}`);
  });

  it('does not widen a selected provider name to a case twin on case-sensitive hosts', () => {
    if (process.platform === 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'cez-provider-env-')); roots.push(root);
    const codex = join(root, 'codex'); mkdirSync(codex); writeFileSync(join(codex, 'config.toml'), '[model_providers.custom]\nenv_key = "Custom_Provider_Key"\n');
    const overlay = { PATH: '/bin' }; registerTrustedAccountEnv(overlay, 'codex', codex);
    const source = { PATH: '/bin', CUSTOM_PROVIDER_KEY: 'case-twin', Custom_Provider_Key: 'selected' };
    const env = buildChildEnv({ backend: 'codex', source, extraEnv: { ...overlay } });
    expect(env.Custom_Provider_Key).toBe('selected');
    expect(env.CUSTOM_PROVIDER_KEY).toBeUndefined();
  });

  it('does not let an unbound overlay select a home or carry its provider grant', () => {
    const root = mkdtempSync(join(tmpdir(), 'cez-provider-env-')); roots.push(root);
    const codex = join(root, 'codex'); mkdirSync(codex); writeFileSync(join(codex, 'config.toml'), '[model_providers.custom]\nenv_key = "CUSTOM_PROVIDER_VAR"\n');
    const source = { PATH: '/bin', CODEX_HOME: codex, CUSTOM_PROVIDER_VAR: 'must-not-arrive' };
    const overlay = { PATH: '/bin', CODEX_HOME: codex, profile: codex };
    expect(buildChildEnv({ backend: 'codex', source, extraEnv: overlay }).CUSTOM_PROVIDER_VAR).toBeUndefined();
  });

  it('carries the trusted account and backend through adapter overlays without granting tools or other runners', () => {
    const root = mkdtempSync(join(tmpdir(), 'cez-provider-env-')); roots.push(root);
    const codex = join(root, 'codex'); mkdirSync(codex); writeFileSync(join(codex, 'config.toml'), '[model_providers.custom]\nenv_key = "CUSTOM_CODEX_PROVIDER"\n');
    const selected = { PATH: '/bin' };
    const source = { PATH: '/bin', CUSTOM_CODEX_PROVIDER: 'codex-secret', CUSTOM_PI_PROVIDER: 'wrong-runner' };
    registerTrustedAccountEnv(selected, 'codex', codex);
    const overlays = [selected, { ...selected }, { ...selected, CI_TOOLS: '1' }];
    for (const overlay of overlays) {
      expect(buildChildEnv({ backend: 'codex', source, extraEnv: overlay }).CUSTOM_CODEX_PROVIDER).toBe('codex-secret');
      expect(buildChildEnv({ backend: 'pi', source, extraEnv: overlay }).CUSTOM_CODEX_PROVIDER).toBeUndefined();
      expect(buildCommandEnv({ source, extraEnv: overlay }).CUSTOM_CODEX_PROVIDER).toBeUndefined();
      expect(Object.keys(overlay)).not.toContain('trusted-account-env');
    }
    writeFileSync(join(codex, 'config.toml'), '[model_providers.custom]\nenv_key = "REPLACEMENT_VAR"\n');
    const updated = { ...source, REPLACEMENT_VAR: 'new-value' };
    const resumed = buildChildEnv({ backend: 'codex', source: updated, extraEnv: { ...selected } });
    expect(resumed.CUSTOM_CODEX_PROVIDER).toBeUndefined();
    expect(resumed.REPLACEMENT_VAR).toBe('new-value');
    registerTrustedAccountEnv(selected, 'codex', undefined);
    expect(buildChildEnv({ backend: 'codex', source: updated, extraEnv: selected }).REPLACEMENT_VAR).toBeUndefined();
  });
});
