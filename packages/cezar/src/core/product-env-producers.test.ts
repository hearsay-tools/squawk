import '../features/automations/agent-tools.testkit.ts';
import '../features/preview/agent-tools.testkit.ts';
import '../ci-wait/tools.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { sealTestRunners } from './runner-registry.testkit.ts';
import { scrubProbeSessionEnv } from '../../scripts/probe-session-env.ts';
import { resolveCapabilities } from '../server/capabilities.ts';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Home } from '../home/home.ts';
import { agentEnv } from '../workflows/run/launch-context.ts';
import { artifactsLaunchPart } from '../built-in-launch-parts.ts';
import { worktreeSetupEnv } from '../worktree-setup.ts';
import type { PreviewHost } from '../features/preview/host.ts';
import { previewLaunchPart } from '../features/preview/launch-part.ts';
import { closePreviewRuntime, startPreviewRuntime } from '../features/preview/runtime.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { buildChildEnv } from './agent-env.ts';
import { codexRunner } from '../runners/codex/definition.ts';

// buildChildEnv reads Codex's allow-list prefixes from the registry; every case drives Codex.

sealTestRunners(codexRunner);
import { squawkToolEnvNames } from '../ci-wait/tools.ts';
import { systemdUnit } from '../server-install/platforms/ubuntu-vps.ts';
import { squawkLaunchdPlist } from '../server-install/platforms/macosx-ngrok.ts';

const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true}); });

it('launch context and continuation env generate only HSQ names', async () => {
  const root = mkdtempSync(join(tmpdir(), 'env-launch-')); roots.push(root);
  mkdirSync(join(root, 'runs'));
  const runId = '11111111-1111-4111-8111-111111111111';
  const context = {dataDir: root, repoRoot: root, home: Home.sandbox(join(root, 'home')), store: {getRun: () => undefined}} as unknown as Parameters<typeof agentEnv>[0];
  const cockpit = {origin: 'http://127.0.0.1:4321', projectId: 'project'};
  const artifacts = await artifactsLaunchPart.contribute({...context, runId, cockpit, env: {}});
  const headless = await artifactsLaunchPart.contribute({...context, runId: 'other', projectId: 'owner', cockpit: undefined, env: {}});
  expect(headless?.env?.HSQ_PROJECT_ID).toBe('owner');
  expect(headless?.env?.HSQ_COCKPIT_URL).toBeUndefined();
  const generated = {...agentEnv(context, cockpit, runId), ...artifacts?.env};
  for (const suffix of ['ARTIFACTS_DIR', 'TASK_DIR', 'TASK_ID', 'COCKPIT_URL', 'PROJECT_ID']) {
    expect(generated[`CEZ_${suffix}`]).toBeUndefined();
    expect(generated[`HSQ_${suffix}`]).toBeDefined();
  }
  expect(agentEnv(context, undefined, runId).CEZ_COCKPIT_URL).toBeUndefined();
  for (const full of ['0', '1']) {
    const env = buildChildEnv({backend: 'codex', source: {CEZ_HOME: '/host', HSQ_HOME: '/host-new', HSQ_AGENT_ENV_FULL: full, HSQ_ENV_PASSTHROUGH: 'HSQ_PROJECT_ID,HSQ_TOOL_TOKEN', HSQ_PROJECT_ID: 'wrong', HSQ_TOOL_TOKEN: 'parent'}, extraEnv: generated});
    expect(env.CEZ_PROJECT_ID).toBeUndefined();
    expect(env.HSQ_PROJECT_ID).toBe('project');
    expect(env.HSQ_TOOL_TOKEN).toBeUndefined(); expect(env.CEZ_HOME).toBeUndefined(); expect(env.HSQ_HOME).toBeUndefined();
  }
});

it('worktree setup owns the task environment and keeps command auth curated', () => {
  const env = worktreeSetupEnv({projectRoot: '/project', runId: 'task', tmpEnv: {TMPDIR: '/scratch'},
    source: {HSQ_TASK_ID: 'parent', HSQ_PROJECT_ROOT: '/parent', GITHUB_TOKEN: 'host', HSQ_HOME: '/host', PATH: '/bin'}});
  expect(env).toMatchObject({TMPDIR: '/scratch', PATH: '/bin'});
  expect(env.HSQ_TASK_ID).toBe('task');
  expect(env.HSQ_PROJECT_ROOT).toBe('/project');
  expect(env.GITHUB_TOKEN).toBeUndefined(); expect(env.HSQ_HOME).toBeUndefined();
});

it('preview CDP address binds only the current name and its grant ends with the session', async () => {
  const grant = {token: 'preview-token', revoke: vi.fn()};
  let usable = true;
  const host = {grantAgent: vi.fn(() => grant), admits: vi.fn(() => usable), close: async () => undefined};
  startPreviewRuntime({home: testHome(), env: {}, cockpitPort: () => undefined}, () => host as unknown as PreviewHost);
  try {
    const part = await previewLaunchPart.contribute({runId: 'task', dataDir: '/data', repoRoot: '/repo', home: testHome(), env: {},
      store: {getRun: () => ({worktreePath: '/wt'})} as never, cockpit: {origin: 'https://cockpit.example', projectId: 'p'}});
    expect(part?.env?.HSQ_PREVIEW_CDP_URL).toBe('wss://cockpit.example/api/v1/preview/cdp/preview-token');
    expect(part?.env?.CEZ_PREVIEW_CDP_URL).toBeUndefined();
    expect(part?.endsWithSession).toBe(true);
    part?.revoke?.(); expect(grant.revoke).toHaveBeenCalledOnce();
    // A checkout that is gone or under removal gets no address and no grant.
    usable = false;
    host.grantAgent.mockClear();
    expect(await previewLaunchPart.contribute({runId: 'task', dataDir: '/data', repoRoot: '/repo', home: testHome(), env: {},
      store: {getRun: () => ({worktreePath: '/wt'})} as never, cockpit: {origin: 'https://cockpit.example', projectId: 'p'}})).toBeUndefined();
    expect(host.admits).toHaveBeenLastCalledWith(expect.objectContaining({ worktreePath: '/wt' }));
    expect(host.grantAgent).not.toHaveBeenCalled();
  } finally {
    await closePreviewRuntime();
  }
});

it('generated intentional clears and native adapter allowlists preserve preferred empty values', () => {
  expect(squawkToolEnvNames({CEZ_AUTOMATIONS: '0', HSQ_AUTOMATIONS: '', HSQ_TOOL_TOKEN: 'token'})).toEqual([
    'HSQ_TOOL_TOKEN', 'HSQ_TOOL_SOCKET', 'HSQ_AUTOMATIONS', 'HSQ_PREVIEW',
  ]);
});

it('service installers emit only HSQ_REMOTE', () => {
  const unit = systemdUnit('/repo', 4321, 'user', '/bin/hsq', undefined);
  expect(unit).not.toContain('Environment=CEZ_REMOTE=1');
  expect(unit).toContain('Environment=HSQ_REMOTE=1');
  const installed = Object.fromEntries([...unit.matchAll(/^Environment=(\w+)=(.*)$/gm)].map(match => [match[1]!, match[2]!]));
  expect(resolveCapabilities({HSQ_REMOTE: '0', ...installed}, '127.0.0.1')).toMatchObject({localHandoff: false, settingsAdmin: false});
  const plist = squawkLaunchdPlist('/repo', 4321, ['/bin/hsq']);
  expect(plist).not.toContain('<key>CEZ_REMOTE</key>\n      <string>1</string>');
  expect(plist).toContain('<key>HSQ_REMOTE</key>\n      <string>1</string>');
  const agent = Object.fromEntries([...plist.matchAll(/<key>((?:CEZ|HSQ)_REMOTE)<\/key>\s*<string>([^<]*)<\/string>/g)].map(match => [match[1]!, match[2]!]));
  expect(resolveCapabilities({HSQ_REMOTE: '0', ...agent}, '127.0.0.1')).toMatchObject({localHandoff: false, settingsAdmin: false});
});

it('approval probes drop both session prefixes and retain matching operator auth names', () => {
  const env: NodeJS.ProcessEnv = {CEZ_TOOL_TOKEN: 'parent', HSQ_TOOL_TOKEN: 'parent', CLAUDE_CODE_SESSION: 'parent',
    CEZ_ENV_PASSTHROUGH: 'KEY', HSQ_ENV_PASSTHROUGH: 'OTHER', CEZ_AGENT_ENV_FULL: '1', HSQ_AGENT_ENV_FULL: '0',
    CEZ_CODEX_BIN: '/legacy', HSQ_CODEX_BIN: '/preferred', PATH: '/bin'};
  scrubProbeSessionEnv(env);
  expect(env).toEqual({HSQ_ENV_PASSTHROUGH: 'OTHER', HSQ_AGENT_ENV_FULL: '0', HSQ_CODEX_BIN: '/preferred', PATH: '/bin'});
});
