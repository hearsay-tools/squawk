import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readlink, realpath, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseUpdateVersion } from '@open-mercato/cezar-contract/version';
import { shellQuote } from '../core/shell-env.ts';
import { productIdentity } from '../home/identity.ts';

const name = productIdentity().npmPackage;
const registry = 'https://registry.npmjs.org/';
const bin = 'dist/hsq.js';
const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const manual = 'Cannot confirm an interactive npx launch. Check the original installation before updating manually.';
export type Installation = { cwd: string; options: string; pin: string | null; identity: string };
export type UpdateLaunch = {
  terminal: boolean;
  reason: string;
  inspect: (version: string) => Promise<Installation | null>;
};
type Facts = { argv: string[]; cwd: string; env: NodeJS.ProcessEnv; entry: string; terminal: boolean };

function renderOption(option: string, value: string) {
  if (!value.trim() || value.length > 4096 || unsafe.test(value)) throw new Error('Unsupported value');
  switch (option) {
    case '--repo':
      if (value.startsWith('-')) break;
      return ` --repo ${shellQuote(value)}`;
    case '--bind-host':
      if (value === 'localhost' || (/^[a-fA-F.\d:]+$/.test(value) && isIP(value))) return ` --bind-host ${value}`;
      break;
    case '--port': case '-p':
      if (/^(0|[1-9]\d{0,4})$/.test(value) && Number(value) <= 65535) return ` ${option} ${value}`;
  }
  throw new Error('Unsupported option');
}

function launchOptions(args: string[]) {
  const { values, positionals, tokens } = parseArgs({ args, tokens: true, allowPositionals: true, options: {
    repo: { type: 'string' }, 'no-project': { type: 'boolean' }, 'no-open': { type: 'boolean' },
    port: { type: 'string', short: 'p' }, 'bind-host': { type: 'string' },
  } });
  if (positionals.length > 1 || (positionals.length && positionals[0] !== 'serve')) return null;
  if (values.repo !== undefined && values['no-project']) return null;
  let options = positionals.length ? ' serve' : '';
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind === 'positional') continue;
    if (token.kind !== 'option' || seen.has(token.name)) return null;
    seen.add(token.name);
    if (token.name === 'no-project') options += ' --no-project';
    else if (token.name === 'no-open') options += ' --no-open';
    else options += renderOption(token.rawName, token.value ?? '');
  }
  return { options, repo: values.repo };
}

function supportedEnvironment(env: NodeJS.ProcessEnv) {
  if (process.platform === 'win32' || !/^\/(?:usr\/)?(?:local\/)?bin\/(?:ba|da|z)?sh$/.test(env.SHELL ?? '')) return false;
  if (env.npm_command !== 'exec' || env.npm_lifecycle_event !== 'npx') return false;
  if (env.npm_lifecycle_script !== "'hsq'" && env.npm_lifecycle_script !== 'hsq') return false;
  if (env.INVOCATION_ID || env.LAUNCH_JOBKEY_LABEL || env.NODE_OPTIONS || env.npm_config_script_shell || env.npm_config_call) return false;
  return !Object.entries(env).some(([key, value]) => /^npm_config_.*registry$/i.test(key) && value !== registry);
}

function npmRequest(env: NodeJS.ProcessEnv) {
  const request = env.npm_config_package;
  const cache = env.npm_config_cache;
  if (!request || !cache || !isAbsolute(cache) || request.length > 300) return null;
  if (request !== name && !request.startsWith(`${name}@`)) return null;
  const spec = request === name ? 'latest' : request.slice(name.length + 1);
  const pin = ['latest', 'nightly', 'dev'].includes(spec) ? null : spec;
  if (pin !== null && !parseUpdateVersion(pin)) return null;
  // libnpmexec keys a single registry request by the first 16 hex digits.
  const key = createHash('sha512').update(request).digest('hex').slice(0, 16);
  const root = join(cache, '_npx', key);
  if (env.npm_config_npx_cache && env.npm_config_npx_cache !== join(cache, '_npx')) return null;
  return { request, root, spec, pin };
}

function candidate({ entry, cwd, env, argv, terminal }: Facts) {
  if (!terminal || !supportedEnvironment(env) || cwd !== env.INIT_CWD || !isAbsolute(cwd) || unsafe.test(cwd)) return null;
  const npm = npmRequest(env);
  if (!npm) return null;
  const { root, request, spec, pin } = npm;
  const pkg = join(root, 'node_modules', name);
  const target = join(pkg, bin);
  const shim = join(root, 'node_modules', '.bin/hsq');
  if (entry !== join(pkg, 'dist/index.js') || (argv[1] !== target && argv[1] !== shim)) return null;
  const parsed = launchOptions(argv.slice(2));
  if (!parsed) return null;
  return { entry, root, pkg, request, spec, target, shim, pin, cwd, ...parsed };
}
type Candidate = NonNullable<ReturnType<typeof candidate>>;

async function regular(path: string) {
  if (await realpath(path) !== path) throw new Error('Redirected file');
  const info = await lstat(path, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n) throw new Error('Not a regular file');
  return `${info.dev}:${info.ino}:${info.ctimeNs}:${info.size}`;
}

async function record(path: string) {
  const identity = await regular(path);
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const opened = await file.stat({ bigint: true });
    const size = Number(opened.size);
    if (identity !== `${opened.dev}:${opened.ino}:${opened.ctimeNs}:${opened.size}` || !size || size > 1_048_576) throw new Error('Invalid size');
    const { buffer, bytesRead } = await file.read(Buffer.alloc(size + 1), 0, size + 1, 0);
    if (bytesRead !== size || identity !== await regular(path)) throw new Error('Changed evidence');
    return { identity, data: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size))) };
  } finally { await file.close(); }
}

async function directory(path: string) {
  const info = await stat(path, { bigint: true });
  if (!info.isDirectory()) throw new Error('Missing directory');
  return `${info.dev}:${info.ino}`;
}

async function shimIdentity(shim: string, target: string) {
  const link = await lstat(shim, { bigint: true });
  if (!link.isSymbolicLink() || await realpath(dirname(shim)) !== dirname(shim)) return null;
  if (resolve(dirname(shim), await readlink(shim)) !== target || await realpath(shim) !== target) return null;
  return `${link.dev}:${link.ino}:${link.ctimeNs}`;
}

async function inspect(input: Candidate) {
  const { cwd, repo, root, request, pkg, target, entry, shim } = input;
  const link = await shimIdentity(shim, target);
  if (!link) return null;
  const [original, installed, lock, ...ids] = await Promise.all([
    record(join(root, 'package.json')), record(join(pkg, 'package.json')), record(join(root, 'package-lock.json')),
    regular(target), regular(entry), directory(cwd), directory(resolve(cwd, repo ?? '.')),
  ]);
  const requests: unknown = original.data._npx?.packages;
  if (!Array.isArray(requests) || requests.length !== 1 || requests[0] !== request) return null;
  const version: unknown = installed.data.version;
  if (installed.data.name !== name || installed.data.bin?.hsq !== bin || typeof version !== 'string') return null;
  const source = lock.data.packages?.[`node_modules/${name}`];
  if (source?.version !== version || source.bin?.hsq !== bin || source.resolved !== `${registry}${name}/-/squawk-${version}.tgz`) return null;
  if (typeof source.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/.test(source.integrity)) return null;
  const identity = [link, original.identity, installed.identity, lock.identity, ...ids].join('|');
  return { identity, version };
}

async function bounded(input: Candidate) {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 1_000); });
  try { return await Promise.race([inspect(input), timeout]); }
  catch { return null; }
  finally { clearTimeout(timer); }
}

/** Snapshot before dispatch. Never keep the environment or raw argv in the review. */
export function captureUpdateLaunch(facts: Facts): UpdateLaunch {
  const terminal = facts.terminal;
  const unsupported = { terminal, reason: manual, inspect: async () => null };
  try {
    const input = candidate(facts);
    if (!input) return unsupported;
    const initial = bounded(input);
    return { terminal, reason: manual, inspect: async version => {
      const first = await initial;
      if (!first || first.version !== version || version === '0.0.0') return null;
      if (input.pin && input.pin !== version) return null;
      const channel = parseUpdateVersion(version)?.pre[0] ?? 'latest';
      if (!input.pin && channel !== input.spec) return null;
      if ((await bounded(input))?.identity !== first.identity) return null;
      return { cwd: input.cwd, pin: input.pin, options: input.options, identity: first.identity };
    } };
  } catch { return unsupported; }
}
