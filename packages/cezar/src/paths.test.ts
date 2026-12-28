import { join } from 'node:path';
import { sealTestRunners } from './core/runner-registry.testkit.ts';
// These tests pin the five built-in runners' agent homes, so they register only those five.
import { registerRunner } from './core/runner-registry.ts';
import { claudeRunner } from './runners/claude/definition.ts';
import { codexRunner } from './runners/codex/definition.ts';
import { opencodeRunner } from './runners/opencode/definition.ts';
import { piRunner } from './runners/pi/definition.ts';
import { ompRunner } from './runners/omp/definition.ts';
import { resolveHome } from './home/resolve.ts'; // test-home-read: import for the annotated sandbox and refusal probes
const env: NodeJS.ProcessEnv = {};
const testHome = () => resolveHome({ purpose: 'cli', env, layout: 'legacy' }); // test-home-read: pure path resolution; result not written
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunnerDefinition } from './core/runner-definition.ts';
import { fixtureRunner } from './runners/fixture/definition.testkit.ts';
import {
  DEFAULT_SERVER_INSTANCE,
  agentHomeDir,
  agentHomePaths,
  claudeStateFilePath,
  instanceSlug,
  runnerSandboxPaths,
  serverLockPath,
  serverStatePath,
} from './paths.ts';
for (const runner of [claudeRunner, codexRunner, opencodeRunner, piRunner, ompRunner]) registerRunner(runner);
sealTestRunners();

describe('paths', () => {
  const original = env.HSQ_HOME;
  afterEach(() => {
    if (original === undefined) delete env.HSQ_HOME;
    else env.HSQ_HOME = original;
  });

  it('the default instance keeps the legacy un-suffixed paths', () => {
    env.HSQ_HOME = '/tmp/cez-home-test';
    expect(serverStatePath(DEFAULT_SERVER_INSTANCE, testHome())).toBe('/tmp/cez-home-test/server.json');
    expect(serverLockPath(DEFAULT_SERVER_INSTANCE, testHome())).toBe('/tmp/cez-home-test/server.install.lock');
  });
});

describe('runnerSandboxPaths', () => {
  const skills = '/home/u/.agents/skills';
  it.each<[string, Record<string, string>, { readOnly: string[]; readWrite: string[] }]>([
    ['claude', {}, { readOnly: [], readWrite: ['/home/u/.claude', '/home/u/.claude.json'] }],
    ['claude', { CLAUDE_CONFIG_DIR: '/o/claude' }, { readOnly: [], readWrite: ['/o/claude'] }],
    ['codex', {}, { readOnly: [skills], readWrite: ['/home/u/.codex'] }],
    ['codex', { CODEX_HOME: '/o/codex' }, { readOnly: [skills], readWrite: ['/o/codex'] }],
    ['opencode', {}, { readOnly: [skills], readWrite: ['/home/u/.config/opencode', '/home/u/.local/share/opencode', '/home/u/.cache/opencode', '/home/u/.local/state/opencode'] }],
    ['opencode', { XDG_CONFIG_HOME: '/x/c', XDG_DATA_HOME: '/x/d', XDG_CACHE_HOME: '/x/k', XDG_STATE_HOME: '/x/s' },
      { readOnly: [skills], readWrite: ['/x/c/opencode', '/x/d/opencode', '/x/k/opencode', '/x/s/opencode'] }],
    ['pi', { PI_CODING_AGENT_DIR: '/o/pi' }, { readOnly: [skills], readWrite: ['/o/pi'] }],
    ['omp', { OMP_PROFILE: 'work' }, { readOnly: [skills, '/home/u/.claude/plugins'], readWrite: [
      '/home/u/.omp/profiles/work/agent', '/home/u/.omp/cache', '/home/u/.omp/logs', '/home/u/.omp/natives', '/home/u/.omp/puppeteer', '/home/u/.omp/run',
    ] }],
  ])('%s under %j', (runner, overrides, expected) => {
    expect(runnerSandboxPaths(runner, { HOME: '/home/u', ...overrides })).toEqual(expected);
  });

  it('gives write access to the agent home of a runner that declares no paths', async () => {
    vi.resetModules();
    const { registerRunner: register, sealRunners } = await import('./core/runner-registry.ts');
    register(fixtureRunner);
    sealRunners();
    const paths = await import('./paths.ts');
    const fixtureEnv = { HOME: '/home/u' };
    expect(paths.runnerSandboxPaths('fixture', fixtureEnv)).toEqual({ readOnly: [], readWrite: [paths.agentHomeDir('fixture', fixtureEnv)] });
  });
});

describe('instanceSlug', () => {
  it('lowercases and turns every non-alnum run (incl. dots) into a single dash', () => {
    expect(instanceSlug('Shop.Example.COM')).toBe('shop-example-com');
    expect(instanceSlug('a__b--c')).toBe('a-b-c');
    expect(instanceSlug('  lead.trail.  ')).toBe('lead-trail');
  });

  it('degenerate/empty input can never escape the instance namespace', () => {
    expect(instanceSlug('')).toBe(DEFAULT_SERVER_INSTANCE);
    expect(instanceSlug(undefined)).toBe(DEFAULT_SERVER_INSTANCE);
    expect(instanceSlug('.-.-')).toBe(DEFAULT_SERVER_INSTANCE);
  });
});

describe('agentHomePaths', () => {
  // hearsay-tools/squawk#3900: one home per registered runner, in registration order.
  it('lists each built-in runner\'s home slot and path, at the defaults and under every override', () => {
    expect(Object.entries(agentHomePaths({ HOME: '/home/u' } as NodeJS.ProcessEnv))).toEqual([
      ['claude', '/home/u/.claude'],
      ['codex', '/home/u/.codex'],
      ['opencodeConfig', '/home/u/.config/opencode'],
      ['pi', '/home/u/.pi/agent'],
      ['omp', '/home/u/.omp/agent'],
    ]);
    expect(Object.entries(agentHomePaths({
      HOME: '/home/u', CLAUDE_CONFIG_DIR: '/o/claude', CODEX_HOME: '/o/codex', XDG_CONFIG_HOME: '/o/xdg',
      PI_CODING_AGENT_DIR: '/o/pi', PI_CONFIG_DIR: '.omp-alt',
    } as NodeJS.ProcessEnv))).toEqual([
      ['claude', '/o/claude'],
      ['codex', '/o/codex'],
      ['opencodeConfig', '/o/xdg/opencode'],
      ['pi', '/o/pi'],
      ['omp', '/o/pi'],
    ]);
    expect(agentHomePaths({ HOME: '/home/u', PI_CONFIG_DIR: '.omp-alt' } as NodeJS.ProcessEnv).omp).toBe('/home/u/.omp-alt/agent');
  });

  it('prefers HOME over USERPROFILE for default agent directories', () => {
    const paths = agentHomePaths({ HOME: '/home/u', USERPROFILE: '/users/other' });
    expect(paths.claude).toBe('/home/u/.claude');
    expect(paths.codex).toBe('/home/u/.codex');
    expect(paths.opencodeConfig).toBe('/home/u/.config/opencode');
    expect(paths.pi).toBe('/home/u/.pi/agent');
    expect(paths.omp).toBe('/home/u/.omp/agent');
  });

  // A fresh module graph holds its own registry, so these definitions reach no other test.
  const freshPaths = async (definitions: readonly RunnerDefinition[]) => {
    vi.resetModules();
    const { registerRunner, sealRunners } = await import('./core/runner-registry.ts');
    for (const definition of definitions) registerRunner(definition);
    sealRunners();
    return import('./paths.ts');
  };

  it('throws naming the runner when its definition has no home resolver', async () => {
    const broken = { ...fixtureRunner, accounts: { ...fixtureRunner.accounts, homeDir: undefined } };
    const paths = await freshPaths([broken as unknown as RunnerDefinition]);
    expect(() => paths.agentHomePaths({ HOME: '/home/u' })).toThrow('Runner fixture declares no agent home');
    expect(() => paths.agentHomeDir('fixture', { HOME: '/home/u' })).toThrow('Runner fixture declares no agent home');
  });

  it('throws naming both runners when two definitions declare one home slot', async () => {
    const paths = await freshPaths([fixtureRunner, { ...fixtureRunner, id: 'fixture-two' }]);
    expect(() => paths.agentHomePaths({ HOME: '/home/u' })).toThrow('Runners fixture and fixture-two both declare the agent home slot fixture.');
  });

  it('resolves the OMP home from PI_CODING_AGENT_DIR, then PI_CONFIG_DIR, then ~/.omp/agent', () => {
    const home = { HOME: '/home/u' };
    expect(agentHomePaths({ ...home } as NodeJS.ProcessEnv).omp).toBe('/home/u/.omp/agent');
    expect(agentHomePaths({ ...home, PI_CONFIG_DIR: '.omp-work' } as NodeJS.ProcessEnv).omp).toBe(
      '/home/u/.omp-work/agent',
    );
    expect(
      agentHomePaths({ ...home, PI_CONFIG_DIR: '.omp-work', PI_CODING_AGENT_DIR: '/opt/omp-agent' } as NodeJS.ProcessEnv)
        .omp,
    ).toBe('/opt/omp-agent');
    // blank values fall through rather than yielding a relative path
    expect(
      agentHomePaths({ ...home, PI_CONFIG_DIR: '  ', PI_CODING_AGENT_DIR: ' ' } as NodeJS.ProcessEnv).omp,
    ).toBe('/home/u/.omp/agent');
  });

  it('discovers a host-selected OMP profile as the default account (OMP_PROFILE, then PI_PROFILE)', () => {
    // omp 18.8.0 reads OMP_PROFILE when it is set at all, else PI_PROFILE; under a profile its
    // agent dir is `<root>/profiles/<name>/agent` and PI_CODING_AGENT_DIR is ignored.
    const home = { HOME: '/home/u' };
    const omp = (env: Record<string, string>) => agentHomePaths({ ...home, ...env } as NodeJS.ProcessEnv).omp;
    expect(omp({ OMP_PROFILE: 'work' })).toBe('/home/u/.omp/profiles/work/agent');
    expect(omp({ OMP_PROFILE: 'work', PI_CODING_AGENT_DIR: '/opt/omp-agent' })).toBe('/home/u/.omp/profiles/work/agent');
    expect(omp({ OMP_PROFILE: 'work', PI_CONFIG_DIR: '.omp-alt' })).toBe('/home/u/.omp-alt/profiles/work/agent');
    expect(omp({ PI_PROFILE: 'other' })).toBe('/home/u/.omp/profiles/other/agent');
    expect(omp({ OMP_PROFILE: 'work', PI_PROFILE: 'other' })).toBe('/home/u/.omp/profiles/work/agent');
    // `default` and a blank OMP_PROFILE both mean no profile — and a set-but-blank OMP_PROFILE
    // still hides PI_PROFILE, exactly as omp reads them.
    expect(omp({ OMP_PROFILE: 'default' })).toBe('/home/u/.omp/agent');
    expect(omp({ OMP_PROFILE: ' ', PI_PROFILE: 'other' })).toBe('/home/u/.omp/agent');
    // A name omp would refuse selects nothing Squawk can describe; fall through to the plain home.
    expect(omp({ OMP_PROFILE: 'Bad Name' })).toBe('/home/u/.omp/agent');
  });

  it('falls through blank agent overrides without ignoring nonblank overrides', () => {
    const paths = agentHomePaths({
      HOME: '/home/u',
      CLAUDE_CONFIG_DIR: ' /opt/claude ',
      CODEX_HOME: '  ',
      XDG_CONFIG_HOME: '',
      PI_CODING_AGENT_DIR: ' ',
      PI_CONFIG_DIR: '.omp-alt',
    });
    expect(paths.claude).toBe('/opt/claude');
    expect(paths.codex).toBe('/home/u/.codex');
    expect(paths.opencodeConfig).toBe('/home/u/.config/opencode');
    expect(paths.pi).toBe('/home/u/.pi/agent');
    expect(paths.omp).toBe('/home/u/.omp-alt/agent');
  });

  it('ignores a blank CLAUDE_CONFIG_DIR rather than yielding a relative path', () => {
    const paths = agentHomePaths({ HOME: '/home/u', CLAUDE_CONFIG_DIR: '   ' } as NodeJS.ProcessEnv);
    expect(paths.claude).toBe('/home/u/.claude');
  });

  it('falls back to USERPROFILE when HOME is unset', () => {
    const profile = 'C:\\Users\\u';
    expect(agentHomePaths({ USERPROFILE: profile }).claude).toBe(join(profile, '.claude'));
  });
});

describe('claudeStateFilePath', () => {
  it('is a SIBLING of the default ~/.claude', () => {
    const env = { HOME: '/home/u' } as NodeJS.ProcessEnv;
    expect(claudeStateFilePath(agentHomeDir('claude', env), env)).toBe('/home/u/.claude.json');
  });

  it('moves INSIDE an overridden config dir', () => {
    const env = { HOME: '/home/u', CLAUDE_CONFIG_DIR: '/home/u/.claude-klaudiusz' } as NodeJS.ProcessEnv;
    expect(claudeStateFilePath(agentHomeDir('claude', env), env)).toBe('/home/u/.claude-klaudiusz/.claude.json');
  });

  it('moves inside for a profile dir passed explicitly, with no env override', () => {
    // The agent-profile path: the env still says "default", but the caller resolved
    // a second account's dir. Reading `dirname()` here would hit the WRONG account's file.
    const env = { HOME: '/home/u' } as NodeJS.ProcessEnv;
    expect(claudeStateFilePath('/home/u/.claude-klaudiusz', env)).toBe('/home/u/.claude-klaudiusz/.claude.json');
  });

  it('reads an account\'s OWN state file when the Squawk process carries an override', () => {
    // Review case: Squawk started with CLAUDE_CONFIG_DIR=/opt/work, and `~/.claude` added as a NAMED
    // account (legal — the discovered account is /opt/work, so it is not a duplicate). The answer is
    // the file INSIDE it, because that is the one the CLI will read when Squawk runs that account as
    // `CLAUDE_CONFIG_DIR=~/.claude claude`. The sibling would describe a login it never uses.
    const env = { HOME: '/home/u', CLAUDE_CONFIG_DIR: '/opt/work' } as NodeJS.ProcessEnv;
    expect(claudeStateFilePath('/home/u/.claude', env)).toBe('/home/u/.claude/.claude.json');
    expect(claudeStateFilePath('/opt/work', env)).toBe('/opt/work/.claude.json');
  });
});
