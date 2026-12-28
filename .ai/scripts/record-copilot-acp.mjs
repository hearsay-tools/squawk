// Manual, quota-consuming recorder for hearsay-tools/squawk#5970. See docs/runners/copilot-wire.md.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WireClient } from './devin-acp/client.mjs';
import { compactStreamChunks, createScrubber } from './devin-acp/scrub.mjs';
import { ProbeError, scenarios, skill } from './copilot-acp/scenarios.mjs';

// Match the Devin recorder's network allowlist, not the host login or task environment.
const NETWORK = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS'];
export function agentEnv(home, env = process.env) {
  const network = Object.fromEntries(NETWORK.filter(key => env[key]).map(key => [key, env[key]]));
  return { ...network, HOME: home, PATH: env.PATH, TERM: 'dumb' };
}

export function serialize(frames, paths) {
  const scrub = createScrubber({ paths });
  const ids = new Map();
  const replace = (key, value) => {
    if (/^(login|accountId|userId|organizationId|token|authorization)$/i.test(key)) return '<redacted>';
    if (typeof value !== 'string') return value;
    return value.replace(/\.\.\.[^\s]*\/copilot-wire-[\w-]+\/repo/g, '/repo').replace(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/gi, id => {
      if (!ids.has(id)) ids.set(id, `<id-${ids.size + 1}>`);
      return ids.get(id);
    });
  };
  const seen = new Set();
  const rows = scrub.rows(compactStreamChunks(frames)).filter(row => keep(row, seen));
  const output = rows.map(row => JSON.stringify(row, replace)).join('\n') + '\n';
  if (scrub.leaks(output).length) throw new Error('Review scrub rules before saving');
  return output;
}

const isProbe = item => item.name.startsWith('wire-');

function keep(row, seen) {
  const update = row.frame?.params?.update;
  if (update?.sessionUpdate === 'agent_thought_chunk') return false;
  if (!['available_commands_update', 'config_option_update'].includes(update?.sessionUpdate)) return true;
  if (update.availableCommands) update.availableCommands = update.availableCommands.filter(isProbe);
  const key = JSON.stringify(row.frame.params);
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

async function session(client, options, action, cwd, home) {
  const response = await open(client, options, cwd);
  if (response.error) {
    if (options.expectError) return;
    throw new Error(`session error ${response.error.code}`);
  }
  const sessionId = options.load ?? response.result.sessionId;
  const prompt = text => client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
  await action({ client, prompt, sessionId, cwd, home });
}

function open(client, options, cwd) {
  const params = { cwd, mcpServers: options.servers ?? [] };
  if (options.load) return client.request('session/load', { ...params, sessionId: options.load });
  return client.request('session/new', params);
}

async function record(name, scenario, home, out) {
  const root = mkdtempSync(join(tmpdir(), 'copilot-wire-'));
  const cwd = join(root, 'repo');
  execFileSync('git', ['init', '-q', cwd], { env: { HOME: root, PATH: process.env.PATH } });
  const frames = [];
  const run = async (options, action = () => {}) => {
    const args = ['--acp', '--no-auto-update', '--disable-builtin-mcps', '--sync-session=off', ...(options.args ?? [])];
    const client = new WireClient({ command: 'copilot', args, cwd, permission: options.permission ?? 'reject_once',
      env: agentEnv(options.signedOut ? root : home), capabilities: { elicitation: { form: {} } } });
    try {
      await client.initialize();
      await session(client, options, action, cwd, home);
    } finally {
      const exit = await client.close();
      frames.push({ args, exit, signedOut: !!options.signedOut }, ...client.frames);
    }
  };
  let failure;
  try {
    await scenario(run, home);
  } catch (error) {
    failure = error instanceof ProbeError ? error.message : 'Probe failed; inspect the partial recording';
    frames.push({ incomplete: true, reason: failure });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const paths = { [cwd]: '/repo', [root]: '/scratch', [home]: '/home/probe', [resolve(fileURLToPath(new URL('../..', import.meta.url)))]: '/source', [process.execPath]: '/bin/node', [homedir()]: '/host' };
  writeFileSync(join(out, `${name}.ndjson`), serialize(frames, paths), { mode: 0o600 });
  if (failure) {
    console.error(`${name}: incomplete recording: ${failure}`);
    process.exitCode = 1;
  } else console.log(name, frames.length);
}

if (import.meta.main) {
  const [, , state, out, ...only] = process.argv;
  if (!out) throw new Error('Expected: <isolated home> <output folder> [scenario ...]');
  const home = realpathSync(state);
  if (home === realpathSync(homedir())) throw new Error('Use an isolated home');
  mkdirSync(out, { recursive: true, mode: 0o700 });
  skill(home, 'wire-probe', 'SKILL-OK');
  skill(home, 'wire-disabled', 'DISABLED-OK');
  const names = only.length ? only : Object.keys(scenarios);
  if (names.some(name => !Object.hasOwn(scenarios, name))) throw new Error('Unknown scenario');
  for (const name of names) await record(name, scenarios[name], home, out);
}
