import { parseSource, same } from './source.mjs';

// Match the exported function from its parameters through the first use of
// started. A call elsewhere (including in dead code) is not a launch proof.
function policy(launch) {
  const source = parseSource('policy.ts', `async function runPluginCommand(args, timeoutMs, stop, options = {}) {
    const [file, ...entry] = options.invocation ?? squawkInvocation();
    let started;
    try { ${launch} } catch { return { kind: 'not-started' }; }
    const { child } = started;
  }`);
  return source.functions.get('runPluginCommand');
}

const inline = policy(`
  started = await startOwnedGroup(file!, [...entry, ...args], {
    env: options.env ?? process.env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    requireStart: process.platform !== 'win32',
    ...(options.readStart ? { readStart: options.readStart } : {}),
  });`);

const split = policy(`
  const argv = [...entry, ...args];
  const env = options.env ?? process.env;
  const launch = { env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'],
    ...(options.readStart ? { readStart: options.readStart } : {}) };
  started = process.platform === 'win32' ? spawnOwnedGroup(file!, argv, launch)
    : await startOwnedGroup(file!, argv, { ...launch, requireStart: true });`);

function imported(source, key, from) {
  const spec = source.imports.get(key);
  return spec?.kind === 'ImportSpecifier' && !spec.typeOnly && spec.imported === key && spec.from === from;
}

export function pluginLaunch(source) {
  const fn = source.functions.get('runPluginCommand');
  if (!fn?.async || fn.generator || source.parentOf.get(fn)?.type !== 'ExportNamedDeclaration') return false;
  const group = '../../detached-process.ts';
  if (!imported(source, 'squawkInvocation', '../../home/squawk-command.ts') || !imported(source, 'startOwnedGroup', group)) return false;
  const windows = source.imports.has('spawnOwnedGroup');
  if (windows && !imported(source, 'spawnOwnedGroup', group)) return false;
  const expected = windows ? split : inline;
  const prefix = fn.body.body.slice(0, expected.body.body.length);
  return same(fn.params, expected.params) && same(prefix, expected.body.body);
}
