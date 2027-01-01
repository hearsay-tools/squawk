import { recoveryDispatch, recoveryFiles } from './recovery.mjs';
import { packageWriters, writerFiles } from './packages.mjs';
import { sites, taskGuards } from './sites.mjs';
import { matches, name, property, resolveAlias, parseSource, same } from './source.mjs';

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
    edges.push({ id, node, unguarded: direct.has(method) || direct.has(callee) });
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
  const inspectionLock = packageWriters(files);
  const manage = files.get('plugin-marketplace/manage/management.ts');
  const child = files.get('plugin-marketplace/manage/child-process.ts');
  const cli = files.get('plugin/cli.ts');
  if (!commands(files.get('plugin-marketplace/manage/command.ts')) ||
    !manage.calls.some(({owner, node}) => owner === 'start' && matches(node, 'this.finish(operation, command)')) ||
    !manage.calls.some(({owner, node}) => owner === 'finish' && matches(node, 'this.outcome(command)')) ||
    !manage.assignments.some(node => matches(node, 'this.run = options.run ?? runPluginCommand')) ||
    !manage.calls.some(({node}) => matches(node, 'this.run(commandArguments(request), commandTimeout(request), this.stopping.signal)')) ||
    !child.calls.some(({node}) => name(node.callee) === 'startOwnedGroup' && matches(node.arguments[1], '[...entry, ...args]')) ||
    !matches(cli.bindings.get('MANAGEMENT'), '{ inspect: inspectCommand, install: installCommand, update: updateCommand, remove: removeCommand }') ||
    !cli.calls.some(({node}) => matches(node, 'MANAGEMENT[args.verb](args, context)'))) {
    throw new Error('package dispatch changed: cockpit -> plugins command -> CLI writer');
  }
  return inspectionLock;
}

export function reviewSites(sources, policy, verifyInspection = () => undefined) {
  const expected = new Map();
  for (const [prefix, paths] of Object.entries(policy)) {
    for (const path of paths) {
      const key = `${prefix}:${path}`;
      expected.set(key, (expected.get(key) ?? 0) + 1);
    }
  }
  const boundaries = [];
  const counts = { task: 0, package: 0 };
  for (const source of sources) {
    for (const { id, node, unguarded } of observed(source)) {
      const remaining = expected.get(id);
      if (!remaining) throw new Error(`unreviewed admission site: ${id}`);
      if (remaining === 1) expected.delete(id);
      else expected.set(id, remaining - 1);
      counts[id.split(':')[0]]++;
      if (unguarded) boundaries.push({ id, node });
    }
  }
  if (expected.size) throw new Error(`missing admission site: ${expected.keys().next().value}`);
  // Classify only the exact lock call proved to stage an inspection. The
  // inventory and all other direct admissions remain mandatory.
  const inspection = verifyInspection();
  const missing = boundaries.filter(edge => edge.id !== 'package:plugin/inspection.ts:inspectUpdate:withPluginsLock' || edge.node !== inspection).map(edge => edge.id);
  return { summary: `${counts.task} task and ${counts.package} package call sites`, missing };
}

export function admission(sources) {
  const files = new Map();
  function* collect() {
    for (const source of sources) {
      if (protectedFiles.includes(source.file) || recoveryFiles.includes(source.file) || source.file.startsWith('plugin-marketplace/manage/') || writerFiles.includes(source.file)) files.set(source.file, source);
      yield source;
    }
  }
  const result = reviewSites(collect(), sites, () => packageDispatch(files));
  taskProtection(files);
  recoveryDispatch(files);
  return result;
}

const gateFile = 'core/maintenance-admission.ts';
const acceptance = 'workflows/run/continuation-acceptance.ts';
export const protectedFiles = [...new Set([gateFile, 'runs/store.ts', acceptance, 'workflows/run/compose.ts', ...taskGuards.map(([file]) => file)])];

function requireGuard(ok, label) {
  if (!ok) throw new Error(`maintenance guard changed: ${label}`);
}

function verifyCheckpoint(owner, guarded, label) {
  if (owner === 'startSupervisedTask') {
    requireGuard(guarded[0].parents.at(-1).type === 'AwaitExpression' && guarded[0].parents.at(-2).type === 'ReturnStatement', label);
    requireGuard(guarded.at(-1).parents.at(-1).type === 'AwaitExpression', label);
  }
  if (owner === 'startRun') {
    const checkpoint = guarded[1];
    requireGuard(matches(checkpoint.node, `arrival.checkpoint(run.id, () => {
      this.context.store.persistence.commitIndex(new Map()); arrival.accepted(run.id);
    })`), label);
    requireGuard(checkpoint.parents.at(-1).type === 'ExpressionStatement' && checkpoint.parents.at(-2).type === 'BlockStatement' &&
      checkpoint.parents.at(-2).body.length === 1 && checkpoint.parents.at(-3).type === 'TryStatement' &&
      checkpoint.parents.at(-4).body.length === 1 && checkpoint.parents.at(-5).finalizer === checkpoint.parents.at(-4), label);
  }
}

function verifyImport(source, owner, acquire, label) {
  const link = source.imports.get(acquire.split('(')[0]);
  const path = '../'.repeat(source.file.split('/').length - 1) || './';
  if (!acquire.includes('.maintenance.') && owner !== 'offer') requireGuard(link?.from === path + gateFile && !link.typeOnly && link.imported === acquire.split('(')[0], label);
}

// A matching call anywhere in the function is not proof. Require the exact acquisition
// and refusal immediately before the enclosing try, and release only in its finally.
function guardedCalls(source, owner, acquire, names, refusal) {
  const variable = refusal ? 'permit' : 'arrival';
  const label = `${source.file}:${owner}`;
  const calls = source.calls.filter(call => call.owner === owner);
  const guarded = calls.filter(({node}) => names.includes(source.code(node.callee)));
  requireGuard(guarded.length === names.length && guarded.every(({node}, i) => source.code(node.callee) === names[i]), label);
  verifyImport(source, owner, acquire, label);
  verifyCheckpoint(owner, guarded, label);
  const region = guarded[0].parents.findLast(p => p.type === 'TryStatement');
  const body = source.parentOf.get(region)?.body;
  const index = body?.indexOf(region);
  requireGuard(region && index >= 0 && guarded.every(call => call.parents.includes(region.block)), label);
  const prefix = `const ${variable} = ${acquire}; ${refusal ? `if (!permit) ${refusal}` : ''}`;
  const cleanup = owner === 'offer' ? `try { permit.release(); } catch { console.warn('[hsq] Cannot release task admission. Maintenance remains blocked.'); }` : `${variable}.release();`;
  const policy = parseSource('policy.ts', `class Guard { #context; async check(){ while (true) { ${prefix} try {} finally { ${cleanup} } } } }`);
  const expected = policy.functions.get('check').body.body[0].body.body;
  const finalizer = expected.pop().finalizer;
  if (owner === 'runWorkflowSteps') requireGuard(body[index - 1].declarations?.[0]?.id.name === 'pending', label);
  const end = owner === 'runWorkflowSteps' ? index - 1 : index;
  requireGuard(same(body.slice(end - expected.length, end), expected) && same(region.finalizer, finalizer), label);
  const releases = calls.filter(({node}) => source.code(node.callee) === `${variable}.release`);
  requireGuard(releases.length === (owner === 'runHeadless' ? 2 : 1) && releases[0].node.start > guarded.at(-1).node.end, label);
}

function receiptPorts(store) {
  for (const [key, fn, expected] of [['begin', 'beginRegisteredArrival', '() => beginRegisteredArrival(this)'],
    ['confirm', 'confirmArrival', '(id: string) => confirmArrival(this, id)']]) {
    const link = store.imports.get(fn);
    requireGuard(link?.from === '../' + gateFile && link.imported === fn && !link.typeOnly, fn);
    const calls = store.calls.filter(c => name(c.node.callee) === fn);
    const field = calls[0]?.parents.findLast(node => node.type === 'ClassProperty');
    requireGuard(calls.length === 1 && name(field?.key) === 'maintenance' && matches(property(field.value, key), expected), fn);
  }
}

function continueCheckpoint(admit) {
  const block = admit.parents.findLast(p => p.type === 'BlockStatement');
  const policy = parseSource('policy.ts', `class Guard { #store; run(){
    if (result.ok) {
      arrival.checkpoint(runId, () => {
        this.#store.persistence.commitIndex(new Map());
        arrival.accepted(runId, priorLive);
      });
    }
    return result;
  } }`);
  requireGuard(same(block.body.slice(-2), policy.functions.get('run').body.body), 'Continue checkpoint');
}

export function taskProtection(files) {
  receiptPorts(files.get('runs/store.ts'));
  for (const [file, ...rule] of taskGuards) guardedCalls(files.get(file), ...rule);
  const manager = files.get('workflows/run.ts');
  const continuation = files.get(acceptance);
  const expression = (source, owner, call, expected) => {
    const found = source.calls.filter(c => c.owner === owner && source.code(c.node.callee) === call);
    requireGuard(found.length === 1 && matches(found[0].node, expected), `${source.file}:${owner}`);
  };
  expression(continuation, 'admitContinuation', 'this.acceptContinuation', 'this.acceptContinuation(runId, opts, deferForCapacity, conversation, admitted, closed)');
  expression(continuation, 'acceptContinuation', 'this.acceptResumedContinuation', 'this.acceptResumedContinuation(runId, opts, deferForCapacity, conversation, admitted, closed, workerOverride)');
  expression(continuation, 'acceptResumedContinuation', 'this.dispatchAcceptedContinuation', 'this.dispatchAcceptedContinuation(runId, toLine, stepId, admitted.resumeSessionId, admitted.targetRunner, prompt, images)');
  requireGuard(matches(continuation.bindings.get('toLine'), 'closed || this.shouldQueueContinuation(admitted, deferForCapacity)'), acceptance);
  const branch = continuation.functions.get('dispatchAcceptedContinuation').body.body[0];
  requireGuard(matches(branch.test, 'toLine') && matches(branch.consequent?.body.at(-1).argument, '{ ok: true }'), acceptance);
  const admit = manager.calls.find(c => c.owner === 'continueRun' && name(c.node.callee) === 'admitContinuation');
  requireGuard(matches(admit?.node.arguments[4], 'arrival.closed'), 'Continue');
  continueCheckpoint(admit);
  const compose = files.get('workflows/run/compose.ts');
  expression(compose, 'composeRunModules', 'host.runContinuation', 'host.runContinuation(...args)');
  expression(compose, 'composeRunModules', 'runControlRef.get().launchQueuedRun', 'runControlRef.get().launchQueuedRun(id, job, continuation)');
  const line = files.get('workflows/run/run-line.ts');
  const claim = parseSource('policy.ts', `class Line { private claimAdmission(candidate: string) {
    try { confirmArrival(this.context.store, candidate); return dispatchPermit(this.context); } catch { return undefined; }
  } }`);
  requireGuard(same(line.functions.get('claimAdmission'), claim.functions.get('claimAdmission')), 'queue claim');
  const automation = files.get('features/automations/task-template.ts');
  const confirmations = automation.calls.filter(c => name(c.node.callee) === 'confirm');
  requireGuard(confirmations.length === 4 && confirmations.every(c => c.parents.at(-1).type === 'ExpressionStatement'), 'automation receipts');
  verifyGate(files.get(gateFile));
}

function verifyGate(source) {
  const policy = parseSource('policy.ts', `export function beginRegisteredArrival(store: object) {
  const home = homes.get(store);
  if (!home) throw new Error('Missing maintenance registration');
  return beginArrival({ home, store });
}
export function dispatchPermit({ home, store }: Target): Permit | undefined {
  const port = ports.get(store) ?? 0;
  const crossing = ticket('task', port);
  return transaction([home.state], ([gate]) => {
    if (gate!.attempt && (!port || gate!.attempt.port === port)) return;
    crossing.acquire(gate!);
    return { release: () => transaction([home.state], ([current]) => crossing.release(current!)) };
  });
}

/** An arrival owns a crossing even while closed. The caller must checkpoint its normal run
 * before recording acceptance. A crash between those writes leaves a crossing, not idle.
 * Preflight callers need only release; the nested synchronous admission identifies the row. */
export function beginArrival({ home, store }: Target) {
  const port = ports.get(store) ?? 0;
  const crossing = ticket('task', port);
  const attempt = transaction([home.state], ([gate]) => {
    crossing.acquire(gate!);
    if (gate!.attempt) gate!.db.exec('UPDATE gate SET revision=revision+1');
    return !port || gate!.attempt?.port === port ? gate!.attempt : undefined;
  });
  let released = false;
  let pending = false;
  return {
    closed: !!attempt,
    checkpoint(id: string, commit: () => void) {
      pending = true;
      checkpointArrival(store, id, () => {
        commit();
        pending = false;
        this.release();
      });
    },
    accepted(id: string, priorLive = false) {
      if (!attempt) return;
      transaction([home.state], ([gate]) => {
        // A refusal may already have reopened. A new attempt cannot close over this ticket.
        if (!gate!.attempt) return;
        verify(gate!, attempt);
        gate!.db.prepare('DELETE FROM arrivals WHERE id=? AND boundary<>?').run(id, attempt.token);
        gate!.db.prepare('INSERT OR IGNORE INTO arrivals(id,prior,boundary) VALUES(?,?,?)')
          .run(id, priorLive ? 'live' : null, attempt.token);
      });
    },
    release() {
      if (released || pending) return;
      transaction([home.state], ([gate]) => crossing.release(gate!));
      released = true;
    },
  };
}

function checkpointArrival(store: object, id: string, commit: () => void): void {
  const pending = uncommitted.get(store) ?? new Map();
  uncommitted.set(store, pending);
  pending.set(id, commit);
  try { confirmArrival(store, id); }
  catch (error) {
    retryCheckpoint(store, id, commit);
    throw error;
  }
}

export function confirmArrival(store: object, id: string): void {
  const pending = uncommitted.get(store);
  pending?.get(id)?.();
  pending?.delete(id);
}

export async function awaitDispatch(target: Target, stopped: () => boolean) {
  while (!stopped()) {
    await new Promise<void>(resolve => retryMaintenance(resolve));
    if (stopped()) return;
    const permit = dispatchPermit(target);
    if (permit) return permit;
  }
}

`);
  for (const [id, fn] of policy.functions) requireGuard(same(source.functions.get(id), fn), id);
}
