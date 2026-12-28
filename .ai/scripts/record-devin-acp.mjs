#!/usr/bin/env node
// Records real `devin acp` sessions for hearsay-tools/squawk#5969. Run by hand, never by CI: it uses
// the quota of the Devin account that is signed in. It needs Node 22 and the `devin` CLI, no install.
//
//   node .ai/scripts/record-devin-acp.mjs login     sign in (once)
//   node .ai/scripts/record-devin-acp.mjs           record every scenario
//   node .ai/scripts/record-devin-acp.mjs --list    show the scenarios
//   node .ai/scripts/record-devin-acp.mjs logout    sign out and delete the recorder's folder
//
// Options: --devin <path>, --out <folder>, --only <a,b>, --model <name>, --jobs <n>, --state <folder>.
// The CLI runs with its own home folder, so your Devin settings and sessions are not used or
// changed. The output has no account data and no paths of your computer. Read it before you share it.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { WireClient } from './devin-acp/client.mjs';
import { SCENARIOS } from './devin-acp/scenarios.mjs';
import { accountValues, compactStreamChunks, createScrubber } from './devin-acp/scrub.mjs';

const PASS_ENV = ['PATH', 'LANG', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'WINDSURF_API_KEY'];

function agentEnv(home) {
  const kept = PASS_ENV.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]);
  return { ...Object.fromEntries(kept), HOME: home, SHELL: '/bin/sh', TERM: 'dumb' };
}

/** The recorder's own Devin home: no imports from other tools or the cloud account, one user skill. */
export function prepareHome(home) {
  const config = join(home, '.config/devin');
  mkdirSync(join(config, 'skills/probe-user'), { recursive: true, mode: 0o700 });
  writeFileSync(join(config, 'config.json'), `${JSON.stringify({ version: 1, auto_update: false, attribution: false, read_config_from: { cloud: false } }, null, 2)}\n`);
  writeFileSync(join(config, 'skills/probe-user/SKILL.md'), '---\nname: probe-user\ndescription: Recording probe probe-user.\n---\nReply with exactly USER-SKILL and nothing else.\n');
}

function authStatus(devin, home) {
  const result = spawnSync(devin, ['auth', 'status'], { env: agentEnv(home), encoding: 'utf8', timeout: 30_000 });
  if (result.error) throw new Error(`Cannot run ${devin}: ${result.error.code}. Install the Devin CLI or pass --devin <path>.`);
  return result.stdout + result.stderr;
}

function running(pattern) {
  return execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n')
    .map(line => /^\s*(\d+)\s+(.*)$/.exec(line)).filter(match => match && match[2].trim() === pattern).map(match => Number(match[1]));
}

function scratchRepository(root) {
  const cwd = join(root, 'repo');
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'ignore', env: { PATH: process.env.PATH, HOME: root } });
  writeFileSync(join(cwd, 'README.md'), 'A scratch repository for a recording.\n');
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=Probe', '-c', 'user.email=probe@example.invalid', 'commit', '-qm', 'init');
  return cwd;
}

/** Writes one NDJSON file, or numbered `.partN.ndjson` parts so every file stays under GitHub's 100 KiB patch limit. */
export function writeNdjson(out, file, rows, maxBytes = 90_000) {
  const lines = rows.map(row => `${JSON.stringify(row)}\n`);
  const body = lines.join('');
  if (file.endsWith('.ndjson')) {
    const stem = file.slice(0, -'.ndjson'.length);
    const partPattern = new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.part\\d+\\.ndjson$`);
    for (const existing of readdirSync(out)) {
      if (existing === file || partPattern.test(existing)) rmSync(join(out, existing), { force: true });
    }
  }
  if (!file.endsWith('.ndjson') || Buffer.byteLength(body, 'utf8') <= maxBytes) {
    writeFileSync(join(out, file), body);
    return [file];
  }
  const stem = file.slice(0, -'.ndjson'.length);
  const written = [];
  let chunk = '';
  let chunkBytes = 0;
  const flush = () => {
    if (!chunk) return;
    const part = `${stem}.part${written.length + 1}.ndjson`;
    writeFileSync(join(out, part), chunk);
    written.push(part);
    chunk = '';
    chunkBytes = 0;
  };
  for (const line of lines) {
    const bytes = Buffer.byteLength(line, 'utf8');
    if (chunk && chunkBytes + bytes > maxBytes) flush();
    chunk += line;
    chunkBytes += bytes;
  }
  flush();
  return written;
}

/** Runs one scenario and writes its frames. Returns the row for the summary. */
export async function recordScenario(name, { devin, home, out, model, values }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'devin-rec-')));
  const emptyHome = join(root, 'empty-home');
  mkdirSync(emptyHome);
  const cwd = scratchRepository(root);
  const scrub = createScrubber({ values, paths: { [root]: '/work', [realpathSync(tmpdir())]: '/tmp', [tmpdir()]: '/tmp', [realpathSync(home)]: '/home/user', [home]: '/home/user', [homedir()]: '/home/user', [fileURLToPath(new URL('.', import.meta.url))]: '/recorder/' } });
  const marker = 40_000 + Math.floor(Math.random() * 40_000);
  const clients = [];
  const files = {};
  const notes = {};
  const context = {
    cwd, emptyHome, marker,
    note: (key, value) => { notes[key] = value; },
    attach: (file, rows) => { files[`${name}.${file}`] = rows.map(row => scrub.frame(row)); },
    running: pattern => running(pattern).length > 0,
    launch: ({ home: other, globalArgs = [], ...options }) => {
      const args = [...globalArgs, 'acp', '--process-model', 'in-process', ...(model ? ['--model', model] : [])];
      const client = new WireClient({ command: devin, args, cwd, env: agentEnv(other ?? home), ...options });
      clients.push(client);
      return client;
    },
  };
  let error;
  try { await SCENARIOS[name].run(context); } catch (failure) { error = `${failure.message} ${clients.at(-1)?.stderr.split('\n').filter(line => / ERROR /.test(line)).at(-1) ?? ''}`.trim(); }
  for (const client of clients) client.killGroup();
  for (const pid of running(`sleep ${marker}`)) process.kill(pid, 'SIGKILL');

  clients.forEach((client, index) => {
    files[`${name}${index ? `-${index + 1}` : ''}.ndjson`] = compactStreamChunks(scrub.rows(client.frames));
  });
  const leaks = [];
  for (const [file, rows] of Object.entries(files)) {
    const body = rows.map(row => `${JSON.stringify(row)}\n`).join('');
    const streamed = rows.map(row => row?.frame?.params?.update?.content?.text ?? '').join('');
    const found = scrub.leaks(`${body}\n${streamed}`);
    if (found.length) leaks.push(`${file} was not saved: it still held ${[...new Set(found)].join(', ')}`);
    else writeNdjson(out, file, rows);
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  return JSON.parse(scrub.text(JSON.stringify({ name, about: SCENARIOS[name].about, ok: !error && !leaks.length, error, leaks, frames: clients.reduce((sum, client) => sum + client.frames.length, 0), notes })));
}

function readExistingSummary(summaryPath) {
  if (!existsSync(summaryPath)) return { cli: undefined, scenarios: [] };
  try {
    const parsed = JSON.parse(readFileSync(summaryPath, 'utf8'));
    return { cli: typeof parsed?.cli === 'string' ? parsed.cli : undefined, scenarios: Array.isArray(parsed?.scenarios) ? parsed.scenarios : [] };
  } catch (error) {
    console.error(`Ignoring unreadable ${summaryPath}: ${error.message}`);
    return { cli: undefined, scenarios: [] };
  }
}

function mergeSummary(existingSummary, { version, names, rows }) {
  const fallbackCli = existingSummary.cli && existingSummary.cli !== 'mixed' ? existingSummary.cli : undefined;
  const merged = new Map();
  for (const row of existingSummary.scenarios) {
    if (row?.name) merged.set(row.name, fallbackCli && !row.cli ? { ...row, cli: fallbackCli } : row);
  }
  for (const name of names) {
    const row = rows.find(item => item.name === name);
    if (row) merged.set(name, { ...row, cli: version });
  }
  const order = [...existingSummary.scenarios.map(row => row?.name), ...names].filter(Boolean);
  const raw = [...new Set(order)].map(name => merged.get(name)).filter(Boolean);
  const versions = [...new Set(raw.map(row => row.cli).filter(Boolean))];
  const mixed = versions.length > 1;
  const scenarios = mixed ? raw : raw.map(({ cli: _cli, ...rest }) => rest);
  return { cli: mixed ? 'mixed' : (versions[0] ?? version), platform: `${process.platform}-${process.arch}`, date: new Date().toISOString().slice(0, 10), scenarios };
}

/** Runs the scenarios, at most `jobs` at a time, and writes summary.json. */
export async function record(names, options) {
  const { out, jobs, devin, home } = options;
  mkdirSync(out, { recursive: true });
  const queue = [...names];
  const rows = [];
  const worker = async () => {
    for (let name = queue.shift(); name; name = queue.shift()) {
      const row = await recordScenario(name, options);
      rows.push(row);
      console.log(`${row.ok ? 'ok    ' : 'FAILED'} ${name}${row.ok ? '' : `: ${[row.error, ...row.leaks].filter(Boolean).join('; ')}`}`);
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  const version = execFileSync(devin, ['--version'], { env: agentEnv(home), encoding: 'utf8' }).trim();
  const summaryPath = join(out, 'summary.json');
  const summary = mergeSummary(readExistingSummary(summaryPath), { version, names, rows });
  const tempPath = `${summaryPath}.tmp.${process.pid}`;
  writeFileSync(tempPath, `${JSON.stringify(summary, null, 2)}\n`);
  renameSync(tempPath, summaryPath);
  return summary;
}

function printScenarios() {
  for (const [name, { about, turns }] of Object.entries(SCENARIOS)) console.log(`${name.padEnd(22)} ${turns} turns  ${about}`);
  return 0;
}

function login({ devin, home }) {
  prepareHome(home);
  return spawnSync(devin, ['auth', 'login', '--force-manual-token-flow'], { env: { ...agentEnv(home), TERM: process.env.TERM ?? 'xterm' }, stdio: 'inherit' }).status ?? 1;
}

function logout({ devin, home }) {
  spawnSync(devin, ['auth', 'logout'], { env: agentEnv(home), stdio: 'inherit' });
  rmSync(home, { recursive: true, force: true });
  return 0;
}

async function recordAll({ devin, home, names, out, model, jobs }) {
  prepareHome(home);
  const turns = names.reduce((sum, name) => sum + SCENARIOS[name].turns, 0);
  const apiKey = process.env.WINDSURF_API_KEY ?? '';
  const status = authStatus(devin, home);
  if (turns > 0 && !apiKey && /not logged in/i.test(status)) throw new Error('Not signed in. Run this script with "login" first.');
  console.log(`Recording ${names.length} scenarios, about ${turns} short model turns.`);
  const summary = await record(names, { devin, home, out, model, jobs, values: [...accountValues(status), apiKey, hostname()] });
  const failed = summary.scenarios.filter(row => !row.ok).map(row => row.name);
  console.log(`Saved in ${out}. ${failed.length ? `Run the failed ones again with --only ${failed.join(',')}` : 'All scenarios ran.'}`);
  return failed.length ? 1 : 0;
}

async function main() {
  const { values: flags, positionals: [verb = 'record'] } = parseArgs({ allowPositionals: true, options: {
    devin: { type: 'string', default: 'devin' }, out: { type: 'string', default: 'devin-recording' }, only: { type: 'string', default: Object.keys(SCENARIOS).join(',') },
    model: { type: 'string' }, jobs: { type: 'string', default: '3' }, state: { type: 'string', default: join(homedir(), '.cache/squawk-devin-recorder') }, list: { type: 'boolean' },
  } });
  if (flags.list) return printScenarios();
  const names = flags.only.split(',');
  const unknown = names.find(name => !Object.hasOwn(SCENARIOS, name));
  if (unknown !== undefined) throw new Error(`Unknown scenario: ${unknown}. Use --list to see them.`);
  const run = { login, logout, record: recordAll }[verb];
  if (!run) throw new Error(`Unknown command: ${verb}. Use login, record or logout.`);
  return run({ ...flags, names, home: join(resolve(flags.state), 'home'), out: resolve(flags.out), jobs: Math.max(1, Number(flags.jobs) || 1) });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 1; });
}
