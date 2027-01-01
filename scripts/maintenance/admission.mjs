import { sites } from './sites.mjs';
import { matches, name, property } from './source.mjs';

const tasks = new Set(`startTask startOperatorRun startSupervisedTask commitSupervisedRun createTaskFromCard
  launchAutomationRun launchScheduledRun startClaimedRun launchRun startRun startRunIdempotent
  createRun createOwnedRun enqueueOwnedRun enqueueJob enqueueContinuation continueRun admitContinuation
  dispatchAcceptedContinuation reviveQueuedRun requeueInterruptedRun launchQueuedRun runContinuation
  #execute #runContinuation launchContinuation runAgentStep startStepSession startContinuationSession
  spawnManagedSession startManagedSession createStoreOwnedRun buildRun checkStepOutcome`.split(/\s+/));
const packages = new Set(`runPluginCommand commandArguments installPlugin updatePlugins removePlugin withPluginsLock
  cleanOrphanStages prunePluginReleases stageCandidate activateAndCommit activateRelease replaceDamagedRelease
  rollBackRelease commitManifest cleanBeforeCommand installCandidate updateOne updateCandidate`.split(/\s+/));

function isTask(source, node, method) {
  const { file } = source;
  if (tasks.has(method)) return true;
  if (method === 'execute') return file.startsWith('workflows/') || ['facade', 'stepLoop', 'definition'].includes(name(node.callee.object));
  if (file.startsWith('features/automations/') && ['launch', 'tryLaunch', 'launchOnce', 'launchReserved'].includes(method)) return true;
  return method === 'request' && node.arguments[1]?.value === '/runs' && !!property(node.arguments[2], 'body');
}

function packagePath(source, arg) {
  const target = arg.type === 'Identifier' ? source.bindings.get(arg.name) ?? arg : arg;
  if (['pluginsManifest', 'installedPlugins'].includes(name(target))) return true;
  if (target.type === 'StringLiteral') return target.value.endsWith('plugins.json');
  return target.type === 'CallExpression' && target.arguments.some(value => value.value === 'plugins.json' || name(value) === 'installedPlugins');
}

function isPackage(source, node, method) {
  const { file } = source;
  if (packages.has(method)) return true;
  if (method === 'writeJson' && file === 'plugin/installer.ts') return true;
  if (file === 'plugin/installer.ts' && /^(renameSync|rmSync|rmdirSync|mkdirSync|removeTree|pruneUnderDataLock|buildCandidate|stagePluginSource|decideTrust|confirm|operation|privateDirectory|replacePrivate|tryTakeLock|releaseLock|removeIfEmpty)$/.test(method)) return true;
  if (file.startsWith('plugin-marketplace/manage/') && ['finish', 'outcome', 'run', 'startOwnedGroup'].includes(method)) return true;
  if (method === 'start' && name(node.callee.object) === 'management') return true;
  return /^(write|append|rename|copy|rm|unlink|replace|mkdir|truncate|open|createWriteStream|atomicWrite)/i.test(method) && node.arguments.some(arg => packagePath(source, arg));
}

function resolve(source, callee) {
  const method = name(callee);
  if (tasks.has(method) || packages.has(method)) return method;
  if (callee.computed && callee.property.type === 'Identifier') return name(source.bindings.get(callee.property.name));
  if (['call', 'apply'].includes(method) && callee.object) return resolve(source, callee.object);
  if (callee.type !== 'Identifier') return method;
  const binding = source.bindings.get(method);
  if (binding?.type === 'MemberExpression' || binding?.type === 'Identifier') return name(binding);
  return source.imports.get(method)?.imported ?? source.aliases.get(method) ?? method;
}

// There is no shared maintenance gate at 1A. These direct admission and dispatch
// boundaries require proof, not another gate per caller. When Hosts/2A introduces
// the shared gate, review the actual gated edges here before retiring their IDs.
const direct = new Set([
  'createRun', 'createOwnedRun', 'admitContinuation', 'runContinuation', 'startManagedSession',
  'withPluginsLock', 'management.start', 'this.run', 'this.facade.execute', 'definition.execute',
]);

function observed(source) {
  const edges = [];
  for (const { node, owner, parents } of source.calls) {
    const method = resolve(source, node.callee);
    const kind = isTask(source, node, method) ? 'task' : isPackage(source, node, method) ? 'package' : null;
    if (!kind) continue;
    const lock = parents.some(p => p.type === 'CallExpression' && name(p.callee) === 'withPluginsLock' && parents.includes(p.arguments[1]));
    const callee = source.code(node.callee);
    const id = `${kind}:${source.file}:${owner}:${callee}${lock ? '@plugins-lock' : ''}`;
    edges.push({ id, unguarded: direct.has(method) || direct.has(callee) });
  }
  return edges;
}

export function admissionSites(source) {
  return observed(source).map(edge => edge.id);
}

function commands(source) {
  const body = source.functions.get('commandArguments')?.body.body;
  if (body?.length !== 1 || !matches(body[0].discriminant, 'request.action')) return false;
  const cases = body[0].cases;
  return cases.length === 5 && ['review-install', 'review-update', 'install', 'update', 'remove'].every(action => {
    const branch = cases.find(item => item.test?.value === action);
    const statement = branch?.consequent[0];
    const args = statement?.argument?.elements;
    return statement?.type === 'ReturnStatement' && args?.[0]?.value === 'plugins' &&
      args[1]?.value === (action.startsWith('review-') ? 'inspect' : action);
  });
}

// Bridge the child-process and computed verb dispatch that a call-name scan
// alone cannot connect to installPlugin, updatePlugins and removePlugin.
function packageDispatch(files) {
  const installer = files.get('plugin/installer.ts');
  const manifest = installer.calls.find(({ node, owner }) => owner === 'commitManifest' && name(node.callee) === 'writeJson');
  if (!matches(manifest?.node, 'new HomeStore(home).writeJson(home.pluginsManifest, next)')) {
    throw new Error('package manifest writer changed');
  }
  const manage = files.get('plugin-marketplace/manage/management.ts');
  const child = files.get('plugin-marketplace/manage/child-process.ts');
  const cli = files.get('plugin/cli.ts');
  if (!commands(files.get('plugin-marketplace/manage/command.ts')) ||
    !manage.assignments.some(node => matches(node, 'this.run = options.run ?? runPluginCommand')) ||
    !manage.calls.some(({node}) => matches(node, 'this.run(commandArguments(request), commandTimeout(request), this.stopping.signal)')) ||
    !child.calls.some(({node}) => name(node.callee) === 'startOwnedGroup' && matches(node.arguments[1], '[...entry, ...args]')) ||
    !matches(cli.bindings.get('MANAGEMENT'), '{ inspect: inspectCommand, install: installCommand, update: updateCommand, remove: removeCommand }') ||
    !cli.calls.some(({node}) => matches(node, 'MANAGEMENT[args.verb](args, context)'))) {
    throw new Error('package dispatch changed: cockpit -> plugins command -> CLI writer');
  }
}

export function reviewSites(sources, policy) {
  const expected = new Map();
  for (const [prefix, paths] of Object.entries(policy)) {
    for (const path of paths) {
      const key = `${prefix}:${path}`;
      expected.set(key, (expected.get(key) ?? 0) + 1);
    }
  }
  const missing = [];
  const counts = { task: 0, package: 0 };
  for (const source of sources) {
    for (const { id, unguarded } of observed(source)) {
      const remaining = expected.get(id);
      if (!remaining) throw new Error(`unreviewed admission site: ${id}`);
      if (remaining === 1) expected.delete(id);
      else expected.set(id, remaining - 1);
      counts[id.split(':')[0]]++;
      if (unguarded) missing.push(id);
    }
  }
  if (expected.size) throw new Error(`missing admission site: ${expected.keys().next().value}`);
  return { summary: `${counts.task} task and ${counts.package} package call sites`, missing };
}

export function admission(sources) {
  const files = new Map();
  function* collect() {
    for (const source of sources) {
      if (source.file.startsWith('plugin-marketplace/manage/') || ['plugin/cli.ts', 'plugin/installer.ts'].includes(source.file)) files.set(source.file, source);
      yield source;
    }
  }
  const result = reviewSites(collect(), sites);
  packageDispatch(files);
  return result;
}
