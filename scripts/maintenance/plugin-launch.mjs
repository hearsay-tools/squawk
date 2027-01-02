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

// Check declarations in the launch function and its enclosing module.
// A var in a later block also binds there, but not one in a nested function.
function bindsInBody(parents, id, body) {
  let node = id;
  let parent = parents.get(node);
  while (['ArrayPattern', 'ObjectPattern', 'RestElement', 'AssignmentPattern', 'ObjectProperty'].includes(parent?.type)) {
    if (parent.type === 'ObjectProperty' && parent.value !== node) return false;
    if (parent.type === 'AssignmentPattern' && parent.left !== node) return false;
    node = parent;
    parent = parents.get(node);
  }
  if (parent?.id !== node) return false;
  if (parent.type !== 'VariableDeclarator') return declaredIn(parents, parent, body);
  const declaration = parents.get(parent);
  if (declaration.kind !== 'var') return declaredIn(parents, declaration, body);
  for (let scope = parents.get(declaration); scope; scope = parents.get(scope)) {
    if (scope === body) return true;
    if (scope.params || scope.type === 'StaticBlock') return false;
  }
  return false;
}

function declaredIn(parents, declaration, body) {
  const scope = parents.get(declaration);
  return scope?.type === 'ExportNamedDeclaration' || scope?.type === 'ExportDefaultDeclaration'
    ? parents.get(scope) === body : scope === body;
}

function shadowsLaunch(source, body, program) {
  if (source.imports.has('process') || source.references.get('process')?.some(id => bindsInBody(source.parentOf, id, program))) return true;
  const names = ['squawkInvocation', 'startOwnedGroup', 'spawnOwnedGroup', 'process'];
  return names.some(key => source.references.get(key)?.some(id => bindsInBody(source.parentOf, id, body)));
}

export function pluginLaunch(source) {
  const fn = source.functions.get('runPluginCommand');
  const declaration = source.parentOf.get(fn);
  if (!fn?.async || fn.generator || declaration?.type !== 'ExportNamedDeclaration') return false;
  const program = source.parentOf.get(declaration);
  if (program?.type !== 'Program') return false;
  const group = '../../detached-process.ts';
  if (!imported(source, 'squawkInvocation', '../../home/squawk-command.ts') || !imported(source, 'startOwnedGroup', group)) return false;
  const windows = source.imports.has('spawnOwnedGroup');
  if (windows && !imported(source, 'spawnOwnedGroup', group)) return false;
  const expected = windows ? split : inline;
  const prefix = fn.body.body.slice(0, expected.body.body.length);
  return same(fn.params, expected.params) && same(prefix, expected.body.body) && !shadowsLaunch(source, fn.body, program);
}
