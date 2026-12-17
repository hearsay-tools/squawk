import '../built-in-wait-kinds.testkit.ts';
import '../core/register-all-runners.testkit.ts';
import { Home } from '../home/home.ts';
import { useTestHome } from '../home/test-home.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentProfilesResponse, AgentProfileResponse } from '@open-mercato/cezar-contract';
import { agentAccountsPath } from '../paths.ts';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { loadAgentAccounts, mergeWriteAgentAccounts } from '../workspace/agent-accounts.ts';
import { enableRemoteSettings } from '../remote-settings.ts';
import { clearProjectProbeCache, registerProject } from '../workspace/projects.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { ProviderAuthService } from '../core/provider-auth.ts';
import { registeredRunners } from '../core/runner-registry.ts';

const PROVIDER_IDS = registeredRunners().map(({ id }) => id);
import { createApp, type ServerDeps } from './server.ts';

// The server reads every registered runner (provider lists, login probes); register the built-ins.

/** Hang guard for the waits below: each ends the moment its condition holds, so the bound only ends a hang. */
const HANG_GUARD_MS = 15_000;

/**
 * `/api/v1/workspace/agent-profiles` (spec 2026-07-29-agent-profiles): extra config dirs for a
 * second login of the same agent CLI.
 *
 * Workspace-level and single-mount — an account belongs to the person and the machine. Writing is
 * a local-machine capability on the same terms as `PUT /api/v1/agent-config/:id`.
 */
describe('agent profiles API', () => {
  const saved = {
    home: process.env.HSQ_HOME,
    remote: process.env.HSQ_REMOTE,
    dryRun: process.env.HSQ_DRY_RUN,
  };
  let home: string;
  let repoRoot: string;
  let store: RunStore;

  beforeEach(() => {
    home = mkdtempSync(join(realpathSync(tmpdir()), 'cez-profiles-home-'));
    repoRoot = mkdtempSync(join(realpathSync(tmpdir()), 'cez-profiles-repo-'));
    useTestHome(home ? Home.sandbox(home) : undefined);
    delete process.env.HSQ_REMOTE;
    // Deterministic on any machine: no real agent CLIs are probed.
    process.env.HSQ_DRY_RUN = '1';
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
    clearProjectProbeCache();
  });

  afterEach(() => {
    store.persistence.flush();
    for (const dir of [home, repoRoot]) rmSync(dir, { recursive: true, force: true });
    for (const [key, value] of [
      ['HSQ_HOME', saved.home],
      ['HSQ_REMOTE', saved.remote],
      ['HSQ_DRY_RUN', saved.dryRun],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const makeApp = (over: Partial<ServerDeps> = {}) =>
    createApp({ home: testHome(), repoRoot, store, manager: {} as RunManager, version: '0.0.0-test', ...over });

  const list = async (): Promise<AgentProfilesResponse> => {
    const res = await apiRequest(makeApp(), '/api/v1/workspace/agent-profiles');
    expect(res.status).toBe(200);
    return (await res.json()) as AgentProfilesResponse;
  };

  const send = async (method: string, path: string, body?: unknown) => {
    const res = await apiRequest(makeApp(), path, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as AgentProfileResponse & { error?: string } };
  };

  /** A directory that looks like a real Claude config dir, so `looksValid` is true. */
  const claudeDir = (name: string): string => {
    const dir = join(home, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'settings.json'), '{}', 'utf8');
    return dir;
  };

  describe('GET', () => {
    it('lists registered providers when an unregistered account row is on disk, and does not probe that row', async () => {
      Home.seedBytes(testHome(), agentAccountsPath(testHome()), Buffer.from(JSON.stringify({
        accounts: [{
          id: 'ghost-work',
          provider: 'ghost',
          configDir: '~/.ghost-work',
          label: 'Ghost',
        }],
      })));
      const body = await list();
      expect(body.profiles.map((profile) => profile.provider)).toEqual([...PROVIDER_IDS]);
      expect(body.profiles.some((profile) => profile.id === 'ghost-work')).toBe(false);
      const status = await send('GET', '/api/v1/workspace/agent-profiles/ghost-work/status');
      expect(status.status).toBe(404);
      const raw = JSON.parse(readFileSync(agentAccountsPath(testHome()), 'utf8')) as { accounts: { id: string }[] };
      expect(raw.accounts.map((row) => row.id)).toEqual(['ghost-work']);
    });

    it('lists only the discovered defaults out of the box — the zero-config state', async () => {
      const body = await list();
      expect(body.editable).toBe(true);
      expect(body.profiles.every((p) => p.isDefault)).toBe(true);
      expect(body.profiles.map((p) => p.provider)).toEqual([...PROVIDER_IDS]);
      expect(body.profiles.every((p) => p.id === 'default')).toBe(true);
    });

    it('names the providers that can carry an account at all — OpenCode and omp cannot', async () => {
      const body = await list();
      expect(body.profileCapableProviders).toEqual(['claude', 'codex', 'pi', 'antigravity']);
      expect(body).not.toHaveProperty('defaults');
      expect(body.profiles.every((p) => !Object.hasOwn(p, 'files'))).toBe(true);
    });

    it('reports each account\'s folder state, and does not refuse one that is missing', async () => {
      const real = claudeDir('claude-klaudiusz');
      await send('POST', '/api/v1/workspace/agent-profiles', { provider: 'claude', configDir: real });
      await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        label: 'not yet',
        configDir: join(home, 'claude-later'),
      });
      const stored = (await list()).profiles.filter((p) => !p.isDefault);
      expect(stored.find((p) => p.path === real)).toMatchObject({ exists: true, looksValid: true });
      // "Add account → Connect → the CLI creates the folder" is the real first-run flow, so a
      // dir that is not there yet is listed honestly rather than rejected.
      expect(stored.find((p) => p.label === 'not yet')).toMatchObject({ exists: false, looksValid: false });
    });

    it('never spawns a CLI for the listing — auth arrives from the per-account route', async () => {
      const { body: created } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        configDir: claudeDir('claude-klaudiusz'),
      });
      // Under HSQ_DRY_RUN the peek answers from its own short-circuit, so assert the SHAPE
      // contract instead: whatever the listing carries, the dedicated route is what probes.
      const res = await apiRequest(
        makeApp(),
        `/api/v1/workspace/agent-profiles/${created.profile.id}/status`,
      );
      expect(res.status).toBe(200);
      const { status } = (await res.json()) as { status: { provider: string; profileId?: string } };
      expect(status.provider).toBe('claude');
      expect(status.profileId).toBe(created.profile.id);
    });
  });

  describe('POST', () => {
    it('allocates a slug from the label, echoing the folder as written', async () => {
      const { status, body } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        label: 'Work account',
        configDir: '~/.claude-klaudiusz',
      });
      expect(status).toBe(201);
      expect(body.profile).toMatchObject({
        id: 'work-account',
        provider: 'claude',
        label: 'Work account',
        configDir: '~/.claude-klaudiusz',
        isDefault: false,
      });
      // `~` is stored as written and expanded only for `path`.
      expect(body.profile.path?.startsWith('~')).toBe(false);
    });

    it('falls back to the folder name when no label is given', async () => {
      const { body } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        configDir: '~/.claude-klaudiusz',
      });
      expect(body.profile.id).toBe('claude-klaudiusz');
    });

    it('never allocates the reserved `default` id', async () => {
      const { body } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        label: 'default',
        configDir: claudeDir('somewhere'),
      });
      expect(body.profile.id).not.toBe('default');
    });

    it('refuses OpenCode — its credentials do not follow its config dir', async () => {
      const { status, body } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'opencode',
        configDir: claudeDir('oc'),
      });
      expect(status).toBe(400);
      expect(body.error).toContain('more than one account');
      expect((await loadAgentAccounts(testHome())).accounts).toEqual([]);
    });

    it('refuses a relative folder — it would resolve against a throwaway worktree', async () => {
      const { status, body } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        configDir: 'relative/dir',
      });
      expect(status).toBe(400);
      expect(body.error).toContain('absolute');
    });

    it('refuses the agent\'s own default folder — that is not a second account', async () => {
      const { status, body } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        configDir: (await list()).profiles.find((p) => p.provider === 'claude')!.path,
      });
      expect(status).toBe(409);
      expect(body.error).toContain('default folder');
    });

    it('refuses a folder another account already uses, seeing through the spelling', async () => {
      const dir = claudeDir('claude-klaudiusz');
      await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        label: 'Work',
        configDir: dir,
      });
      // Same directory, different string — two accounts sharing one session store would make
      // "which account am I on?" unanswerable.
      const { status, body } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        label: 'Also work',
        configDir: `${dir}/`,
      });
      expect(status).toBe(409);
      expect(body.error).toContain('already used by "Work"');
    });

    it('lets two DIFFERENT providers be added independently', async () => {
      expect((await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        configDir: claudeDir('claude-klaudiusz'),
      })).status).toBe(201);
      expect((await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'codex',
        configDir: claudeDir('codex-klaudiusz'),
      })).status).toBe(201);
      expect((await loadAgentAccounts(testHome())).accounts).toHaveLength(2);
    });

    it('adds a pi account at any absolute folder, like Claude and Codex', async () => {
      const dir = join(home, 'pi-work', 'agent');
      const { status, body } = await send('POST', '/api/v1/workspace/agent-profiles', { provider: 'pi', configDir: dir });
      expect(status).toBe(201);
      expect(body.profile).toMatchObject({ provider: 'pi', path: dir, isDefault: false });
    });

    it('refuses omp — it selects a login by profile name, not by folder', async () => {
      const { status, body } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'omp',
        configDir: join(home, '.omp', 'profiles', 'work'),
      });
      expect(status).toBe(400);
      expect(body.error).toContain('omp cannot carry more than one account');
      expect((await loadAgentAccounts(testHome())).accounts).toEqual([]);
    });

    it('400s an unknown key rather than dropping it silently', async () => {
      const { status } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        configDir: '/tmp/x',
        totalNonsense: 12345,
      });
      expect(status).toBe(400);
    });
  });

  describe('PATCH', () => {
    const create = async (label: string, dir: string) => {
      const { body } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        label,
        configDir: dir,
      });
      return body.profile;
    };

    it('renames without touching the folder', async () => {
      const profile = await create('Work', claudeDir('claude-klaudiusz'));
      const { status, body } = await send('PATCH', `/api/v1/workspace/agent-profiles/${profile.id}`, {
        label: 'Client A',
      });
      expect(status).toBe(200);
      expect(body.profile).toMatchObject({ id: profile.id, label: 'Client A', configDir: profile.configDir });
    });

    it('repoints the folder', async () => {
      const profile = await create('Work', claudeDir('claude-klaudiusz'));
      const moved = claudeDir('claude-moved');
      const { status, body } = await send('PATCH', `/api/v1/workspace/agent-profiles/${profile.id}`, {
        configDir: moved,
      });
      expect(status).toBe(200);
      expect(body.profile.path).toBe(moved);
    });

    it('refuses a folder another account already uses', async () => {
      await create('Work', claudeDir('claude-klaudiusz'));
      const second = await create('Client', claudeDir('claude-client'));
      const { status } = await send('PATCH', `/api/v1/workspace/agent-profiles/${second.id}`, {
        configDir: join(home, 'claude-klaudiusz'),
      });
      expect(status).toBe(409);
    });

    it('allows a no-op repoint of an account onto its OWN folder', async () => {
      const dir = claudeDir('claude-klaudiusz');
      const profile = await create('Work', dir);
      const { status } = await send('PATCH', `/api/v1/workspace/agent-profiles/${profile.id}`, {
        configDir: dir,
      });
      expect(status).toBe(200);
    });

    it('404s an unknown id and rewrites nothing (read-first)', async () => {
      await create('Work', claudeDir('claude-klaudiusz'));
      const before = readFileSync(agentAccountsPath(testHome()), 'utf8');
      const { status, body } = await send('PATCH', '/api/v1/workspace/agent-profiles/nope', { label: 'x' });
      expect(status).toBe(404);
      expect(body.error).toContain('unknown account');
      expect(readFileSync(agentAccountsPath(testHome()), 'utf8')).toBe(before);
    });

    it('404s an account whose provider is not registered, and leaves its row on disk', async () => {
      Home.seedBytes(testHome(), agentAccountsPath(testHome()), Buffer.from(JSON.stringify({
        accounts: [{ id: 'ghost-work', provider: 'ghost', configDir: '~/.ghost-work', label: 'Ghost' }],
      })));
      const before = readFileSync(agentAccountsPath(testHome()), 'utf8');
      const { status, body } = await send('PATCH', '/api/v1/workspace/agent-profiles/ghost-work', { label: 'Renamed' });
      expect(status).toBe(404);
      expect(body.error).toContain('unknown account');
      expect(readFileSync(agentAccountsPath(testHome()), 'utf8')).toBe(before);
    });

    it('400s an empty body', async () => {
      const profile = await create('Work', claudeDir('claude-klaudiusz'));
      expect((await send('PATCH', `/api/v1/workspace/agent-profiles/${profile.id}`, {})).status).toBe(400);
    });
  });

  describe('DELETE', () => {
    it('deregisters, leaving the folder untouched', async () => {
      const dir = claudeDir('claude-klaudiusz');
      const { body: created } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        configDir: dir,
      });
      const { status, body } = await send('DELETE', `/api/v1/workspace/agent-profiles/${created.profile.id}`);
      expect(status).toBe(200);
      expect(body).toEqual({ removed: true, id: created.profile.id });
      expect((await loadAgentAccounts(testHome())).accounts).toEqual([]);
      expect(readFileSync(join(dir, 'settings.json'), 'utf8')).toBe('{}');
    });

    it('scrubs every project reference in the SAME write, so no dangling id is observable', async () => {
      const first = await registerProject(repoRoot, undefined, testHome());
      const { body: created } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        configDir: claudeDir('claude-klaudiusz'),
      });
      await mergeWriteAgentAccounts((s) => {
        s.selections[first.root] = { claude: created.profile.id, codex: 'kept' };
      }, testHome());

      await send('DELETE', `/api/v1/workspace/agent-profiles/${created.profile.id}`);

      expect((await loadAgentAccounts(testHome())).selections[first.root]).toEqual({ codex: 'kept' });
    });

    it('404s an account whose provider is not registered, and keeps its row and selection', async () => {
      Home.seedBytes(testHome(), agentAccountsPath(testHome()), Buffer.from(JSON.stringify({
        accounts: [{ id: 'ghost-work', provider: 'ghost', configDir: '~/.ghost-work', label: 'Ghost' }],
        selections: { '/repo': { ghost: 'ghost-work' } },
      })));
      const { status, body } = await send('DELETE', '/api/v1/workspace/agent-profiles/ghost-work');
      expect(status).toBe(404);
      expect(body.error).toContain('unknown account');
      const raw = JSON.parse(readFileSync(agentAccountsPath(testHome()), 'utf8')) as {
        accounts: { id: string }[];
        selections: Record<string, Record<string, string>>;
      };
      expect(raw.accounts.map((row) => row.id)).toEqual(['ghost-work']);
      expect(raw.selections).toEqual({ '/repo': { ghost: 'ghost-work' } });
    });

    it('drops the whole selection object when the deleted account was its only key', async () => {
      const first = await registerProject(repoRoot, undefined, testHome());
      const { body: created } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        configDir: claudeDir('claude-klaudiusz'),
      });
      await mergeWriteAgentAccounts((store) => {
        store.selections[first.root] = { claude: created.profile.id };
      }, testHome());
      await send('DELETE', `/api/v1/workspace/agent-profiles/${created.profile.id}`);
      const raw = JSON.parse(readFileSync(agentAccountsPath(testHome()), 'utf8')) as {
        selections: Record<string, unknown>;
      };
      // The whole row goes when its last account does — no empty object left behind.
      expect(raw.selections[first.root]).toBeUndefined();
    });

    it('404s an unknown id', async () => {
      expect((await send('DELETE', '/api/v1/workspace/agent-profiles/nope')).status).toBe(404);
    });
  });

  describe('PUT selection — which account a project uses', () => {
    const create = async (label: string) => {
      const { body } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        label,
        configDir: claudeDir(`claude-${label}`),
      });
      return body.profile;
    };
    const select = (projectId: string, provider: string, profileId: string | null) =>
      send('PUT', '/api/v1/workspace/agent-profiles/selection', { projectId, provider, profileId });

    it('stores the choice keyed by the project\'s ROOT, not its slug', async () => {
      const project = await registerProject(repoRoot, undefined, testHome());
      const account = await create('work');

      const { status, body } = await select(project.id, 'claude', account.id);
      expect(status).toBe(200);
      // Keyed by root, so the selection survives the registry being rebuilt under a new slug.
      expect((body as unknown as { selections: Record<string, unknown> }).selections).toEqual({
        [project.root]: { claude: account.id },
      });
      expect((await loadAgentAccounts(testHome())).selections[project.root]).toEqual({ claude: account.id });
    });

    it('is carried back by the listing, so one query serves every account surface', async () => {
      const project = await registerProject(repoRoot, undefined, testHome());
      const account = await create('work');
      await select(project.id, 'claude', account.id);
      expect((await list()).selections).toEqual({ [project.root]: { claude: account.id } });
    });

    it('clears to the discovered account on null, storing absence rather than "default"', async () => {
      const project = await registerProject(repoRoot, undefined, testHome());
      const account = await create('work');
      await select(project.id, 'claude', account.id);

      await select(project.id, 'claude', null);
      const raw = JSON.parse(readFileSync(agentAccountsPath(testHome()), 'utf8')) as {
        selections: Record<string, unknown>;
      };
      // The row goes entirely when its last provider is cleared — never `{"claude":"default"}`.
      expect(raw.selections[project.root]).toBeUndefined();
    });

    it('treats the reserved `default` id as "clear" too', async () => {
      const project = await registerProject(repoRoot, undefined, testHome());
      const account = await create('work');
      await select(project.id, 'claude', account.id);
      await select(project.id, 'claude', 'default');
      expect((await loadAgentAccounts(testHome())).selections[project.root]).toBeUndefined();
    });

    it('leaves the other providers alone — one key per write', async () => {
      const project = await registerProject(repoRoot, undefined, testHome());
      const claude = await create('work');
      const { body: codex } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'codex',
        label: 'cx',
        configDir: claudeDir('codex-klaudiusz'),
      });
      await select(project.id, 'claude', claude.id);
      await select(project.id, 'codex', codex.profile.id);
      await select(project.id, 'claude', null);
      expect((await loadAgentAccounts(testHome())).selections[project.root]).toEqual({ codex: codex.profile.id });
    });

    it('accepts the reserved `default` boot alias as the project', async () => {
      const project = await registerProject(repoRoot, undefined, testHome());
      const account = await create('work');
      const { status } = await select('default', 'claude', account.id);
      expect(status).toBe(200);
      expect((await loadAgentAccounts(testHome())).selections[project.root]).toEqual({ claude: account.id });
    });

    it('404s an unknown project rather than storing an orphan row', async () => {
      await create('work');
      const { status, body } = await select('nope', 'claude', 'work');
      expect(status).toBe(404);
      expect(body.error).toContain('unknown project');
      expect((await loadAgentAccounts(testHome())).selections).toEqual({});
    });

    it('400s an unknown account rather than silently degrading to the default', async () => {
      const project = await registerProject(repoRoot, undefined, testHome());
      const { status, body } = await select(project.id, 'claude', 'never-added');
      expect(status).toBe(400);
      expect(body.error).toContain('unknown claude account');
      expect((await loadAgentAccounts(testHome())).selections).toEqual({});
    });

    it('400s an account belonging to a DIFFERENT provider', async () => {
      const project = await registerProject(repoRoot, undefined, testHome());
      const account = await create('work');
      expect((await select(project.id, 'codex', account.id)).status).toBe(400);
    });

    it('400s a null project — there is no machine-wide default to write', async () => {
      const account = await create('work');
      const { status } = await send('PUT', '/api/v1/workspace/agent-profiles/selection', { projectId: null, provider: 'claude', profileId: account.id });
      expect(status).toBe(400);
      expect(JSON.parse(readFileSync(agentAccountsPath(testHome()), 'utf8'))).not.toHaveProperty('defaults');
    });
  });

  describe('the listing never pays a CLI spawn (perf contract)', () => {
    // Dry-run short-circuits provider auth entirely, which would make "no spawns" true for the
    // wrong reason. These two cases need the real probe path, with an injected command runner.
    beforeEach(() => {
      delete process.env.HSQ_DRY_RUN;
    });

    it('probes NOTHING while building the listing', async () => {
      // The regression this guards: auth used to be probed inline, costing one shell-out per
      // provider PLUS one per account on every cold load — 2.5s on a real machine with 4 accounts.
      const spawns: string[] = [];
      const app = makeApp({
        providerAuth: new ProviderAuthService({
          runCommand: async (executable) => {
            spawns.push(executable);
            return { stdout: '{"loggedIn":true}', stderr: '', exitCode: 0 };
          },
        }),
      });
      await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        configDir: claudeDir('claude-klaudiusz'),
      });

      const res = await apiRequest(app, '/api/v1/workspace/agent-profiles');
      expect(res.status).toBe(200);
      expect(spawns).toEqual([]);
      // …and it says so honestly: no row claims a status it never checked.
      const body = (await res.json()) as { profiles: Array<{ status?: unknown }> };
      expect(body.profiles.every((p) => p.status === undefined)).toBe(true);
    });

    it('the per-account status route is what actually probes', async () => {
      const spawns: string[] = [];
      const app = makeApp({
        providerAuth: new ProviderAuthService({
          runCommand: async (executable) => {
            spawns.push(executable);
            return { stdout: '{"loggedIn":true}', stderr: '', exitCode: 0 };
          },
        }),
      });
      const res = await apiRequest(app, '/api/v1/workspace/agent-profiles/default:claude/status');
      expect(res.status).toBe(200);
      expect(((await res.json()) as { status: { status: string } }).status.status).toBe('connected');
      expect(spawns.length).toBeGreaterThan(0);
    });

    /**
     * …and the reason the listing may serve cache-only is that the cache is WARM by then.
     *
     * The live-server path pre-warms every account at boot — the same `socketHub` gate
     * `refreshHealth` uses, which is why no other suite here spawns anything. Without this the
     * first reader of each row still paid a shell-out; it had only moved off the listing.
     */
    it('warms every account at boot, extra accounts included, so the FIRST listing is complete', async () => {
      await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        label: 'work',
        configDir: claudeDir('claude-klaudiusz'),
      });
      const spawns: string[] = [];
      const app = makeApp({
        socketHub: { registerTopic: () => undefined, registerTopicFamily: () => undefined, handleUpgrade: () => undefined, close: () => undefined, onClose: () => () => undefined },
        providerAuth: new ProviderAuthService({
          runCommand: async (executable) => {
            spawns.push(executable);
            return { stdout: '{"loggedIn":true}', stderr: '', exitCode: 0 };
          },
        }),
      });

      // The warm is fire-and-forget, so wait for the account row — the last thing it learns.
      let body: AgentProfilesResponse | undefined;
      await vi.waitFor(async () => {
        const res = await apiRequest(app, '/api/v1/workspace/agent-profiles');
        body = (await res.json()) as AgentProfilesResponse;
        expect(body.profiles.every((p) => p.status !== undefined)).toBe(true);
      }, { timeout: HANG_GUARD_MS });
      // Including the extra account, which `providerAuth.status()` alone would never have covered.
      expect(body!.profiles.find((p) => p.label === 'work')?.status).toMatchObject({
        status: 'connected',
        profileId: 'work',
      });

      // And the listings that follow are served from memory: no further spawn, ever.
      const after = spawns.length;
      for (let i = 0; i < 3; i += 1) await apiRequest(app, '/api/v1/workspace/agent-profiles');
      expect(spawns.length).toBe(after);
    });

    it('re-checking one account does not throw away what it knows about the others', async () => {
      // The regression: a single `forgetProfileStatus()` cleared the whole per-account cache, so
      // "Check again" on one row — or repointing it — made every other account cold again.
      for (const label of ['work', 'other']) {
        await send('POST', '/api/v1/workspace/agent-profiles', {
          provider: 'claude',
          label,
          configDir: claudeDir(`claude-${label}`),
        });
      }
      const spawns: string[] = [];
      const app = makeApp({
        providerAuth: new ProviderAuthService({
          runCommand: async (executable) => {
            spawns.push(executable);
            return { stdout: '{"loggedIn":true}', stderr: '', exitCode: 0 };
          },
        }),
      });
      for (const id of ['work', 'other']) {
        expect((await apiRequest(app, `/api/v1/workspace/agent-profiles/${id}/status`)).status).toBe(200);
      }
      const warmed = spawns.length;

      // Force a re-probe of `work` only.
      await apiRequest(app, '/api/v1/workspace/agent-profiles/work/status?refresh=1');
      expect(spawns.length).toBe(warmed + 1);
      // `other` is still known, so it costs nothing.
      await apiRequest(app, '/api/v1/workspace/agent-profiles/other/status');
      expect(spawns.length).toBe(warmed + 1);
    });
  });

  it('404s an unknown account, and a bare `default` that names no agent, on the status route', async () => {
    for (const id of ['nope', 'default']) {
      const { status, body } = await send('GET', `/api/v1/workspace/agent-profiles/${id}/status`);
      expect(status, id).toBe(404);
      expect(body.error).toBe(`unknown account: ${id}`);
    }
  });

  describe('hosted mode (HSQ_REMOTE)', () => {
    beforeEach(() => {
      process.env.HSQ_REMOTE = '1';
    });

    it('lists configured accounts without host paths and exposes project-id selections', async () => {
      const project = await registerProject(repoRoot, undefined, testHome());
      const dir = claudeDir('claude-work');
      await mergeWriteAgentAccounts((store) => {
        store.accounts.push({ id: 'work', provider: 'claude', configDir: dir, label: 'Work', addedAt: '' });
        store.selections[project.root] = { claude: 'work' };
      }, testHome());

      const body = await list();
      expect(body.editable).toBe(false);
      expect(body.selections).toEqual({});
      expect(body.projectSelections[project.id]).toEqual({ claude: 'work' });
      expect(body.projectSelections.default).toEqual({ claude: 'work' });
      const work = body.profiles.find((p) => p.id === 'work');
      expect(work).toMatchObject({ id: 'work', provider: 'claude', label: 'Work', isDefault: false });
      for (const profile of body.profiles) {
        expect(profile.configDir).toBeUndefined();
        expect(profile.path).toBeUndefined();
      }
      expect(JSON.stringify(body)).not.toContain(home);
      expect(JSON.stringify(body)).not.toContain(repoRoot);
    });

    it('populates default projectSelections from bootRoot when the boot project is unregistered', async () => {
      const dir = claudeDir('claude-work');
      await mergeWriteAgentAccounts((store) => {
        store.accounts.push({ id: 'work', provider: 'claude', configDir: dir, label: 'Work', addedAt: '' });
        store.selections[repoRoot] = { claude: 'work' };
      }, testHome());

      const body = await list();
      expect(body.editable).toBe(false);
      expect(body.selections).toEqual({});
      expect(body.projectSelections.default).toEqual({ claude: 'work' });
      expect(JSON.stringify(body)).not.toContain(repoRoot);
    });

    it('does not leak host paths when saving a project selection fails', async () => {
      const project = await registerProject(repoRoot, undefined, testHome());
      const dir = claudeDir('claude-work');
      await mergeWriteAgentAccounts((store) => {
        store.accounts.push({ id: 'work', provider: 'claude', configDir: dir, label: 'Work', addedAt: '' });
      }, testHome());
      // Clearing with profileId: null skips profile lookup and hits mergeWriteAgentAccounts directly.
      rmSync(agentAccountsPath(testHome()), { force: true });
      mkdirSync(agentAccountsPath(testHome()), { recursive: true });
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const failed = await send('PUT', '/api/v1/workspace/agent-profiles/selection', {
          projectId: project.id,
          provider: 'claude',
          profileId: null,
        });
        expect(failed.status).toBe(500);
        expect(failed.body.error).toBe('Could not save account selection.');
        expect(JSON.stringify(failed.body)).not.toContain(home);
      } finally {
        errSpy.mockRestore();
      }
    });

    it('allows per-account status reads and project selection without exposing host paths', async () => {
      const project = await registerProject(repoRoot, undefined, testHome());
      const dir = claudeDir('claude-work');
      await mergeWriteAgentAccounts((store) => {
        store.accounts.push({ id: 'work', provider: 'claude', configDir: dir, label: 'Work', addedAt: '' });
      }, testHome());

      const defaultStatus = await send('GET', '/api/v1/workspace/agent-profiles/default:claude/status');
      expect(defaultStatus.status).toBe(200);
      const workStatus = await send('GET', '/api/v1/workspace/agent-profiles/work/status');
      expect(workStatus.status).toBe(200);

      const selected = await send('PUT', '/api/v1/workspace/agent-profiles/selection', {
        projectId: 'default',
        provider: 'claude',
        profileId: 'work',
      });
      expect(selected.status).toBe(200);
      const selectedBody = selected.body as unknown as {
        selections: Record<string, unknown>;
        projectSelections: Record<string, unknown>;
      };
      expect(selectedBody.selections).toEqual({});
      expect(selectedBody.projectSelections[project.id]).toEqual({ claude: 'work' });
      expect(selectedBody.projectSelections.default).toEqual({ claude: 'work' });
      expect(JSON.stringify(selected.body)).not.toContain(repoRoot);
      expect((await loadAgentAccounts(testHome())).selections[project.root]).toEqual({ claude: 'work' });
    });

    it('409s account management mutations without remote-settings admin and persists nothing', async () => {
      for (const [method, path, payload] of [
        ['POST', '/api/v1/workspace/agent-profiles', { provider: 'claude', configDir: '/tmp/x' }],
        ['PATCH', '/api/v1/workspace/agent-profiles/work', { label: 'x' }],
        ['DELETE', '/api/v1/workspace/agent-profiles/work', undefined],
      ] as const) {
        const { status, body } = await send(method, path, payload);
        expect(status, `${method} ${path}`).toBe(409);
        expect(body.error).toContain('remote-settings enable');
      }
      expect((await loadAgentAccounts(testHome())).accounts).toEqual([]);
    });

    it('allows full account management and returns copyable CLI connect commands when remote-settings is granted', async () => {
      await enableRemoteSettings(4321, process.env, new Date(), testHome());
      delete process.env.HSQ_DRY_RUN;
      const providerAuth = new ProviderAuthService({
        platform: 'linux',
        runCommand: async () => ({ stdout: '{"loggedIn":false}', stderr: '', exitCode: 1 }),
      });
      const openTerminal = vi.fn(async () => true);
      const app = makeApp({ squawkPort: () => 4321, providerAuth, openTerminal });

      const createdRes = await apiRequest(app, '/api/v1/workspace/agent-profiles', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'claude', label: 'Work', configDir: claudeDir('claude-work') }),
      });
      expect(createdRes.status).toBe(201);
      const created = (await createdRes.json()) as AgentProfileResponse;
      expect(created.profile.configDir).toBe(claudeDir('claude-work'));

      const listed = (await (await apiRequest(app, '/api/v1/workspace/agent-profiles')).json()) as AgentProfilesResponse;
      expect(listed.editable).toBe(true);
      expect(listed.profiles.find((p) => p.id === created.profile.id)?.path).toBe(claudeDir('claude-work'));

      const connectRes = await apiRequest(app, '/api/v1/providers/connect', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'claude', profileId: created.profile.id }),
      });
      expect(connectRes.status).toBe(409);
      const connectBody = (await connectRes.json()) as { error: string; command?: string };
      expect(connectBody.error).toContain('Run this command on the machine hosting Squawk');
      expect(connectBody.command).toContain('CLAUDE_CONFIG_DIR=');
      expect(openTerminal).not.toHaveBeenCalled();

      const renamedRes = await apiRequest(app, `/api/v1/workspace/agent-profiles/${created.profile.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'Apptension' }),
      });
      expect(renamedRes.status).toBe(200);

      const deletedRes = await apiRequest(app, `/api/v1/workspace/agent-profiles/${created.profile.id}`, {
        method: 'DELETE',
      });
      expect(deletedRes.status).toBe(200);
    });

    it('keeps non-loopback binds read-only even when the port has a remote-settings grant', async () => {
      await enableRemoteSettings(4321, process.env, new Date(), testHome());
      const app = makeApp({ squawkPort: () => 4321, bindHost: '0.0.0.0' });
      const listed = (await (await apiRequest(app, '/api/v1/workspace/agent-profiles')).json()) as AgentProfilesResponse;
      expect(listed.editable).toBe(false);
      const created = await apiRequest(app, '/api/v1/workspace/agent-profiles', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'claude', configDir: claudeDir('claude-work') }),
      });
      expect(created.status).toBe(409);
    });
  });

  /**
   * `POST /api/v1/providers/connect` aimed at a NAMED account — the last mile of "add → Connect →
   * the CLI creates the folder", and the branch the cockpit now calls.
   */
  describe('connect, aimed at one account', () => {
    it('re-probes rather than answering "already connected" from a warm cache', async () => {
      // The trap: `profileStatus` serves the per-account cache, and a CONNECTED answer stands for
      // ten minutes. Without an eviction, Connect after a `claude /logout` opens nothing and says
      // "already connected" — and contradicts this module's own claim that opening a login is an
      // explicit invalidation point rather than something that waits out a window.
      delete process.env.HSQ_DRY_RUN;
      let loggedIn = true;
      let spawns = 0;
      const providerAuth = new ProviderAuthService({
        platform: 'linux',
        runCommand: async (executable) => {
          spawns += 1;
          if (executable !== 'claude') return { stdout: 'unrecognized', stderr: '', exitCode: 0 };
          return loggedIn
            ? { stdout: '{"loggedIn":true}', stderr: '', exitCode: 0 }
            : { stdout: '{"loggedIn":false}', stderr: '', exitCode: 1 };
        },
      });
      const app = makeApp({ providerAuth, openTerminal: async () => true });
      const { body: created } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        configDir: claudeDir('claude-klaudiusz'),
      });
      // Warm the account's cache with the connected answer…
      await providerAuth.profileStatus('claude', {
        id: created.profile.id,
        configDir: claudeDir('claude-klaudiusz'),
      });
      const warmed = spawns;
      loggedIn = false; // …then log out behind Squawk's back, as a terminal would.

      const res = await apiRequest(app, '/api/v1/providers/connect', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'claude', profileId: created.profile.id }),
      });
      expect(res.status).toBe(200);
      // Opened a terminal for the logout it actually found — not "already connected".
      expect(await res.json()).toMatchObject({ opened: true });
      expect(spawns).toBeGreaterThan(warmed);
    });

    it('refuses a named account in hosted mode without settingsAdmin BEFORE resolving it', async () => {
      // Without `settingsAdmin`, resolving first would build a command carrying the account's
      // absolute host path. Refuse before resolving so no host path or account id error leaks.
      const { body: created } = await send('POST', '/api/v1/workspace/agent-profiles', {
        provider: 'claude',
        configDir: claudeDir('claude-klaudiusz'),
      });
      process.env.HSQ_REMOTE = '1';
      for (const profileId of [created.profile.id, 'no-such-account']) {
        const res = await apiRequest(makeApp(), '/api/v1/providers/connect', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: 'claude', profileId }),
        });
        expect(res.status).toBe(409);
        const answer = (await res.json()) as { error: string; command?: string };
        // No host path, and the same words whether or not the id exists.
        expect(answer.command).toBeUndefined();
        expect(answer.error).toContain('remote-settings enable');
        expect(JSON.stringify(answer)).not.toContain(home);
      }
    });
  });
});
