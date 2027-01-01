import { sites } from './sites.mjs';
import { matches, name, property, resolveAlias } from './source.mjs';

const tasks = new Set(`startTask startOperatorRun startSupervisedTask commitSupervisedRun createTaskFromCard
  launchAutomationRun launchScheduledRun startClaimedRun launchRun startRun startRunIdempotent
  createRun createOwnedRun enqueueOwnedRun enqueueJob enqueueContinuation continueRun admitContinuation
  dispatchAcceptedContinuation reviveQueuedRun requeueInterruptedRun launchQueuedRun runContinuation
  #execute #runContinuation launchContinuation runAgentStep startStepSession startContinuationSession
  spawnManagedSession startManagedSession createStoreOwnedRun buildRun checkStepOutcome`.split(/\s+/));
const packages = new Set(`runBackupCommand runMigrationCommand restoreBackup restoreHomeRecovery restorePinnedRecovery
  restoreFile restoreRecovery restoreOutsideWrite checkPluginRecovery runPluginCommand commandArguments installPlugin updatePlugins removePlugin withPluginsLock
  cleanOrphanStages prunePluginReleases stageCandidate activateAndCommit activateRelease replaceDamagedRelease
  rollBackRelease commitManifest cleanBeforeCommand installCandidate updateOne updateCandidate`.split(/\s+/));

function isTask(source, node, method) {
  const { file } = source;
  if (tasks.has(method)) return true;
  if (method === 'execute') return file.startsWith('workflows/') || ['facade', 'stepLoop', 'definition'].includes(name(node.callee.object));
  if (file.startsWith('features/automations/') && ['launch', 'tryLaunch', 'launchOnce', 'launchReserved'].includes(method)) return true;
  return method === 'request' && node.arguments[1]?.value === '/runs' && !!property(node.arguments[2], 'body');
}

function packagePath(source, arg, seen = new Set()) {
  const target = resolveAlias(source, arg);
  if (!target || seen.has(target)) return false;
  seen.add(target);
  if (['pluginsManifest', 'installedPlugins'].includes(name(target))) return true;
  if (name(target) === 'path' && target.object) {
    const location = resolveAlias(source, target.object);
    if (name(location?.callee) === 'homeFileLocation') {
      const file = resolveAlias(source, location.arguments[1]);
      return file?.type !== 'StringLiteral' || file.value === 'plugins.json';
    }
  }
  if (target.type === 'StringLiteral') return target.value.endsWith('plugins.json');
  if (target.type === 'ArrayExpression') return target.elements.some(value => packagePath(source, value, seen));
  if (target.type === 'TemplateLiteral') return target.quasis.some(part => part.value.cooked?.endsWith('plugins.json'));
  return target.type === 'CallExpression' && target.arguments.some(value => packagePath(source, value, seen));
}

function isPackage(source, node, method) {
  const { file } = source;
  if (packages.has(method)) return true;
  if (file === 'home/store.ts' && method === 'replace' && name(node.callee.object) === 'log') return true;
  if (method === 'writeJson' && file === 'plugin/installer.ts') return true;
  if (file === 'plugin/installer.ts' && /^(renameSync|rmSync|rmdirSync|mkdirSync|removeTree|pruneUnderDataLock|buildCandidate|stagePluginSource|decideTrust|confirm|operation|privateDirectory|replacePrivate|tryTakeLock|releaseLock|removeIfEmpty)$/.test(method)) return true;
  if (file.startsWith('plugin-marketplace/manage/') && ['finish', 'outcome', 'run', 'startOwnedGroup'].includes(method)) return true;
  if (method === 'start' && name(node.callee.object) === 'management') return true;
  return /^(write|append|rename|copy|rm|unlink|replace|mkdir|truncate|open|createWriteStream|atomicWrite)/i.test(method) && node.arguments.some(arg => packagePath(source, arg));
}

function resolve(source, target, callee) {
  const method = name(target) ?? name(callee);
  if (tasks.has(method) || packages.has(method)) return method;
  if (target.computed && target.property.type === 'Identifier') return name(resolveAlias(source, target.property));
  if (['call', 'apply'].includes(method) && target.object) return name(resolveAlias(source, target.object));
  if (target.type === 'Identifier') return source.imports.get(method)?.imported ?? method;
  return method;
}

// There is no shared maintenance gate at 1A. These direct admission and dispatch
// boundaries require proof, not another gate per caller. When Hosts/2A introduces
// the shared gate, review the actual gated edges here before retiring their IDs.
const direct = new Set([
  'createRun', 'createOwnedRun', 'admitContinuation', 'runContinuation', 'startManagedSession',
  'store.restoreFile', 'store.restoreRecovery', 'withPluginsLock', 'management.start', 'this.run', 'this.facade.execute', 'definition.execute',
]);

function observed(source) {
  const edges = [];
  for (const { node, owner, parents } of source.calls) {
    const bound = [];
    const target = resolveAlias(source, node.callee, bound);
    const method = resolve(source, target, node.callee);
    const call = { callee: target, arguments: [...bound, ...node.arguments] };
    const kind = isTask(source, call, method) ? 'task' : isPackage(source, call, method) ? 'package' : null;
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

// A dynamic backup file can be plugins.json. The two store calls below are
// outside the installer lock. Their CLI restrictions are not maintenance gates.
const recoveryFiles = ['workspace/backup-cli.ts', 'home/migration-cli.ts', 'home/recovery.ts',
  'home/store.ts', 'server/home-recovery-routes.ts', 'home/legacy-recovery.ts'];

function edge(source, owner, expected) {
  const calls = source.calls.filter(call => call.owner === owner && matches(call.node, expected));
  return calls.length === 1 ? calls[0] : undefined;
}

function restrictTask(backup) {
  const rules = backup.functions.get('checkPluginRecovery')?.body.body;
  const predicates = [`file !== 'plugins.json'`, `action === 'accept'`, `action === 'import'`, `action === 'restore' && inTaskContext(env)`];
  return rules?.length === predicates.length && rules.every((rule, i) => {
    if (!matches(rule.test, predicates[i]) || rule.alternate) return false;
    const exit = rule.consequent.type === 'BlockStatement' ? rule.consequent.body.at(-1) : rule.consequent;
    return exit?.type === (i === 0 ? 'ReturnStatement' : 'ThrowStatement');
  });
}

function cliRestrictions(backup, migration) {
  const live = backup.functions.get('runBackupCommand')?.body.body[0]?.block?.body;
  const legacy = migration.functions.get('runMigrationCommand')?.body.body[0]?.block?.body;
  const restore = edge(backup, 'runBackupCommand', 'restoreBackup(restore.file, restore.at, home)');
  const pinned = edge(migration, 'runMigrationCommand', 'restorePinnedRecovery(file, legacy)');
  if (!live || !legacy || !restore || !pinned) return false;
  const guard = live.find(p => matches(p.expression, 'checkPluginRecovery(file, command, env)'));
  const check = legacy.find(p => matches(p.test, 'action') && matches(p.consequent.expression, 'checkPluginRecovery(file, action, env)'));
  return guard?.end < restore.node.start && check?.end < pinned.node.start &&
    restore.parents.some(p => live.includes(p) && matches(p.test, 'restore')) &&
    pinned.parents.some(p => legacy.includes(p) && matches(p.test, 'file !== undefined && action')) &&
    pinned.parents.some(p => matches(p.test, `action === 'restore'`) && p.consequent.expression === pinned.node);
}

function httpRestrictions(routes) {
  const restore = edge(routes, 'createHomeRecoveryRoutes', `restoreHomeRecovery(home, c.req.valid('json').file, c.req.valid('json').detectedAt)`);
  const post = restore?.parents.findLast(p => name(p.callee) === 'post');
  const files = post?.callee.object;
  const local = files?.callee?.object;
  const guarded = node => name(node?.callee) === 'use' && node.arguments.length === 2 && node.arguments[0].value === '/home/recovery/*';
  return post?.arguments[0].value === '/home/recovery/restore' && guarded(files) && guarded(local) &&
    matches(local.arguments[1], `async (c, next) => {
      if (!localHandoff()) return c.json({error: 'Home recovery actions require a local cockpit.'}, 403);
      return next();
    }`) && matches(files.arguments[1], `async (c, next) => {
      const body = await c.req.json().catch(() => undefined);
      if (body && typeof body === 'object' && 'file' in body && typeof body.file === 'string') {
        if (body.file.startsWith('remote-settings/')) return c.json({error: 'Remote settings grants require the host CLI.'}, 403);
        if (body.file.startsWith('mcp-tokens/')) return c.json({error: 'MCP bearer tokens require the host CLI.'}, 403);
        if (body.file === 'plugins.json') return c.json({error: 'Installed plugins require the host CLI.'}, 403);
      }
      return next();
    }`);
}

function legacyExclusion(source) {
  const write = edge(source, 'resolveLegacyRecovery', 'store.writeJson(path, merged)');
  const branch = write?.parents.findLast(p => p.type === 'IfStatement');
  const guard = branch?.consequent.body?.[0];
  const policy = source.functions.get('importable')?.body.body;
  return matches(branch?.test, `action === 'import'`) && matches(guard?.test, '!importable(source)') &&
    guard.consequent.type === 'ThrowStatement' && policy?.length === 2 &&
    matches(policy[1].argument, String.raw`entry.path !== 'plugins.json' && source.regular && source.bytes !== null && /\.json(?:\.bak)?$/.test(entry.path)
      && entry.target?.path === entry.path && entry.target.kind === homeFileKind(entry.path)`);
}

export function recoveryDispatch(files) {
  const [backup, migration, recovery, store, routes, legacy] = recoveryFiles.map(file => files.get(file));
  if (!restrictTask(backup) || !cliRestrictions(backup, migration) || !httpRestrictions(routes) || !legacyExclusion(legacy) ||
    !edge(recovery, 'restoreHomeRecovery', 'restorePinnedRecovery(file, home, detectedAt)') ||
    !edge(backup, 'restoreBackup', 'restorePinnedRecovery(file, home)') ||
    !edge(backup, 'restoreBackup', 'store.restoreFile(homeFileLocation(home, file).path, restored)') ||
    !edge(backup, 'restorePinnedRecovery', 'store.restoreRecovery(homeFileLocation(home, file).path, detectedAt)') ||
    !edge(store, 'restoreOutsideWrite', 'this.restoreRecovery(path)') ||
    !edge(store, 'restoreRecovery', 'this.restoreFile(path, log.recoveryBytes(flag), Boolean(outside && reset))') ||
    !edge(store, 'restoreFile', 'log.replace(path, bytes)')) {
    throw new Error('package recovery dispatch or restrictions changed');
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
      if (recoveryFiles.includes(source.file) || source.file.startsWith('plugin-marketplace/manage/') || ['plugin/cli.ts', 'plugin/installer.ts'].includes(source.file)) files.set(source.file, source);
      yield source;
    }
  }
  const result = reviewSites(collect(), sites);
  packageDispatch(files);
  recoveryDispatch(files);
  return result;
}
