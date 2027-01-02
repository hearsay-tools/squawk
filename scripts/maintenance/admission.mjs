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

function statements(code) {
  return parseSource('policy.ts', `class Guard { #context; #store; #modules; async run(){ ${code} } }`).functions.get('run').body.body;
}

function verifyStart(region, guarded, label) {
  const [input, creation, setup, result] = region.block.body;
  requireGuard(input?.declarations?.[0]?.id.name === 'effectiveInput' && creation?.declarations?.[0]?.init === guarded[0].node &&
    creation.declarations[0].id.name === 'run' && matches(guarded[0].node.arguments[1], 'id => arrival.bind(id)') &&
    setup?.type === 'TryStatement' && matches(result?.argument, 'run'), label);
  requireGuard(same(setup.finalizer?.body, statements(`
    try {
      arrival.checkpoint(run.id, admission => {
        this.context.store.persistence.commitIndex(new Map([[run.id, run]]), undefined, { admission });
      });
    } finally {
      this.peers.line.enqueueJob(run.id, atTaskHead.queuedPayload(workflow, effectiveInput));
      void this.peers.line.pump();
    }`)), `${label}: durable queue`);
}

function verifyOwnedCommit(region, guarded, label) {
  const [bind, creation, ...tail] = region.block.body;
  requireGuard(matches(bind?.expression, 'arrival.bind(workspace.ownerRunId)') && creation?.declarations?.[0]?.init === guarded[1].node &&
    creation.declarations[0].id.name === 'worker', `${label}: bound crossing`);
  requireGuard(same(tail, statements(`
    accepted = true;
    try {
      arrival.checkpoint(worker.id, admission => {
        project.store.persistence.commitIndex(new Map([[worker.id, worker]]), undefined, { admission });
      });
    } finally { project.manager.enqueueOwnedRun(worker.id); }
    return worker;`)), `${label}: durable queue`);
}

function verifyImport(source, owner, acquire, label) {
  const method = owner === 'continueRun' ? 'beginArrival' : acquire.split('(')[0];
  const link = source.imports.get(method);
  const path = '../'.repeat(source.file.split('/').length - 1) || './';
  if (!acquire.includes('.maintenance.') && owner !== 'offer') requireGuard(link?.from === path + gateFile && !link.typeOnly && link.imported === method, label);
}

function typedAcquisition(owner, acquire) {
  const refusal = owner === 'startOperatorRun'
    ? 'return { error: error.message, status: 409 };'
    : "throw new DelegationPolicyError('incompatible_state', error.message);";
  return `let arrival;
    try { arrival = ${acquire}; }
    catch (error) { if (error instanceof MaintenanceStateUnavailable) ${refusal} throw error; }`;
}

function guardPrefix(owner, acquire, variable, refusal) {
  if (['startOperatorRun', 'startSupervisedTask', 'commitSupervisedRun'].includes(owner)) return typedAcquisition(owner, acquire);
  if (owner === 'continueRun') return `const admission = ${acquire};
    if ('error' in admission) return { ok: false, error: admission.error };
    const { arrival } = admission;`;
  return `const ${variable} = ${acquire}; ${refusal ? `if (!permit) ${refusal}` : ''}`;
}

function guardCleanup(owner, variable) {
  if (owner === 'commitSupervisedRun') return 'if (!accepted) arrival.reject(workspace.ownerRunId); arrival.release();';
  return `${variable}.release();`;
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
  const region = guarded[0].parents.findLast(p => p.type === 'TryStatement');
  const body = source.parentOf.get(region)?.body;
  const index = body?.indexOf(region);
  requireGuard(region && index >= 0 && guarded.every(call => call.parents.includes(region.block)), label);
  const prefix = guardPrefix(owner, acquire, variable, refusal);
  const cleanup = guardCleanup(owner, variable);
  const expected = statements(`while (true) { ${prefix} try {} finally { ${cleanup} } }`)[0].body.body;
  const finalizer = expected.pop().finalizer;
  if (owner === 'runWorkflowSteps') requireGuard(body[index - 1].declarations?.[0]?.id.name === 'pending', label);
  const end = owner === 'runWorkflowSteps' ? index - 1 : index;
  requireGuard(same(body.slice(end - expected.length, end), expected) && same(region.finalizer, finalizer), label);
  if (owner === 'startRun') verifyStart(region, guarded, label);
  if (owner === 'commitSupervisedRun') verifyOwnedCommit(region, guarded, label);
  if (owner === 'continueRun') continueCheckpoint(source, region);
  if (owner === 'startSupervisedTask') {
    requireGuard(guarded[0].parents.at(-1).type === 'AwaitExpression' && guarded[0].parents.at(-2).type === 'ReturnStatement', label);
    requireGuard(guarded.at(-1).parents.at(-1).type === 'AwaitExpression', label);
  }
  const releases = calls.filter(({node}) => source.code(node.callee) === `${variable}.release`);
  requireGuard(releases.length === (owner === 'runHeadless' ? 2 : 1) && releases[0].node.start > guarded.at(-1).node.end, label);
}

function receiptPorts(store) {
  const create = store.functions.get('createRun');
  requireGuard(name(create?.params[1]) === 'bindAdmission' && same(create.body.body, statements(`
    if (this.openFailure) throw this.openFailure;
    const run = this.buildRun(input, randomUUID());
    const admission = bindAdmission?.(run.id);
    try {
      if (this.db) {
        if (!this.claims.claimFamilies([run.id]).has(run.id)) throw new RunWriteRefusedError(run.id, 'foreign');
        assertProjectWritable(this.dataDir);
        run.squawkCode = this.db.reserveRootCode(run.id);
      }
    } catch (error) {
      if (admission) this.persistence.discardAdmission(admission);
      this.claims.releaseUnpublishedClaim(run.id);
      throw error;
    }
    this.held.set(run.id, run);
    this.retention.pruneOldRuns();
    this.persistence.touch(run, undefined);
    return run;`)), 'bind before root publication');
  const field = store.calls.find(c => name(c.node.callee) === 'beginRegisteredArrival')?.parents.findLast(node => node.type === 'ClassProperty');
  for (const [key, fn, expected] of [['begin', 'beginRegisteredArrival', '() => beginRegisteredArrival(this)'],
    ['confirm', 'confirmArrival', '(id: string) => confirmArrival(this, id)']]) {
    const link = store.imports.get(fn);
    requireGuard(link?.from === '../' + gateFile && link.imported === fn && !link.typeOnly, fn);
    const calls = store.calls.filter(c => name(c.node.callee) === fn);
    requireGuard(calls.length === 1 && calls[0].parents.includes(field) && name(field?.key) === 'maintenance' && matches(property(field.value, key), expected), fn);
  }
  for (const method of ['admissionOrder', 'bindAdmission', 'discardAdmission']) {
    const arg = method === 'admissionOrder' ? 'id' : 'admission';
    requireGuard(matches(property(field.value, method), `${arg} => this.persistence.${method}(${arg})`), method);
  }
}

function continueCheckpoint(source, region) {
  const helpers = parseSource('policy.ts', `function beginContinueArrival(context: RunModuleContext, store: { maintenance: { confirm(id: string): void } }, runId: string) {
  let arrival: ReturnType<typeof beginArrival> | undefined;
  try {
    arrival = beginArrival(context);
    try { store.maintenance.confirm(runId); }
    catch (error) { throw error instanceof MaintenanceStateUnavailable ? error : new MaintenanceStateUnavailable(error); }
    return { arrival } as const;
  } catch (error) {
    arrival?.release();
    if (error instanceof MaintenanceStateUnavailable) return { error: error.message } as const;
    throw error;
  }
}

function acceptContinueArrival(arrival: ReturnType<typeof beginArrival>, runId: string, accept: () => ContinuationResult): ContinuationResult {
  try { return accept(); }
  catch (error) {
    arrival.reject(runId);
    throw error;
  }
}
`);
  for (const [id, fn] of helpers.functions) requireGuard(same(source.functions.get(id), fn), id);
  requireGuard(same(region.block.body, statements(`
    const priorLive = !!record && isLiveRecord(record);
    const result = acceptContinueArrival(arrival, runId, () => this.#modules.continuationAcceptance.admitContinuation(
      runId, opts, deferForCapacity, conversation, arrival.closed, () => arrival.bind(runId, priorLive)));
    if (result.ok) {
      arrival.checkpoint(runId, admission => {
        const current = this.#store.getRun(runId);
        if (!current) throw new Error('Continuation run disappeared before admission checkpoint');
        this.#store.persistence.commitIndex(new Map([[runId, current]]), undefined, { admission });
      }, priorLive);
    } else arrival.reject(runId);
    return result;`)), 'Continue checkpoint');
}

// A worker binds before its atomic continuation record. A root binds immediately before
// move, never before restoring the archive flag (that write can commit on its own).
function checkBinding(continuation, owner) {
  const untouched = owner === 'commitUntouchedContinuation';
  const record = untouched ? 'current' : 'run';
  const body = continuation.functions.get(owner).body.body;
  const [worker, root] = body.slice(untouched ? -3 : -2);
  requireGuard(matches(worker.test, `${record}.delegation?.role === 'worker'`) && !worker.alternate, owner);
  const [attempt, commit] = worker.consequent.body;
  requireGuard(same(attempt, statements(`try { bindAdmission?.(); } catch (error) {
    ${untouched ? 'if (identityStaged && workerOverride) this.finalizeWorkerIdentity(runId, workerOverride.previous);' : ''}
    void this.host.finishWorkerExecution(runId);
    return admissionRefusal(error, checkpointUnavailable(${record}));
  }`)[0]) && commit?.type === 'ReturnStatement' &&
    matches(commit.argument.callee, 'this.commitWorkerContinuationRecord'), owner);
  const prior = untouched ? 'this.context.store.archive.setArchived(runId, false);' : '';
  const move = untouched
    ? "'continue-line', { stopping: undefined, ...clearPendingFinish, ...queuedPatch, ...this.nonWorkerRevisionPatch(runId, current) }"
    : 'exit, { ...acceptedPatch, ...this.nonWorkerRevisionPatch(runId, run) }';
  requireGuard(same(root.block?.body, statements(`${prior} bindAdmission?.(); this.context.store.move(runId, ${move});
    ${untouched ? 'this.context.store.persistence.flush();' : ''}`)), owner);
}

export function taskProtection(files) {
  receiptPorts(files.get('runs/store.ts'));
  for (const [file, ...rule] of taskGuards) guardedCalls(files.get(file), ...rule);
  const continuation = files.get(acceptance);
  const expression = (source, owner, call, expected) => {
    const found = source.calls.filter(c => c.owner === owner && source.code(c.node.callee) === call);
    requireGuard(found.length === 1 && matches(found[0].node, expected), `${source.file}:${owner}`);
  };
  const replay = files.get('server/task-actor-spawn.ts').functions.get('replayExistingSpawn');
  requireGuard(same(replay.body.body.slice(-2), statements('project.store.maintenance.confirm(existing.id); return existing;')), 'worker replay');
  expression(continuation, 'admitContinuation', 'this.acceptContinuation', 'this.acceptContinuation(runId, opts, deferForCapacity, conversation, admitted, closed, bindAdmission)');
  expression(continuation, 'acceptContinuation', 'this.acceptResumedContinuation', 'this.acceptResumedContinuation(runId, opts, deferForCapacity, conversation, admitted, closed, workerOverride, bindAdmission)');
  expression(continuation, 'acceptContinuation', 'this.acceptUntouchedContinuation', 'this.acceptUntouchedContinuation(runId, opts, admitted.supersedes, conversation, workerOverride, bindAdmission)');
  expression(continuation, 'acceptUntouchedContinuation', 'this.commitUntouchedContinuation', 'this.commitUntouchedContinuation(runId, current, message, conversation, workerOverride, identityStaged, opts.cardMessage, bindAdmission)');
  expression(continuation, 'acceptResumedContinuation', 'this.checkpointContinuation', `this.checkpointContinuation(runId, run, toLine ? 'continue-line' : 'continue-now', acceptedPatch, continuationStep, conversation, workerOverride, bindAdmission)`);
  checkBinding(continuation, 'checkpointContinuation');
  checkBinding(continuation, 'commitUntouchedContinuation');
  expression(continuation, 'acceptResumedContinuation', 'this.dispatchAcceptedContinuation', 'this.dispatchAcceptedContinuation(runId, toLine, stepId, admitted.resumeSessionId, admitted.targetRunner, prompt, images)');
  requireGuard(matches(continuation.bindings.get('toLine'), 'closed || this.shouldQueueContinuation(admitted, deferForCapacity)'), acceptance);
  const branch = continuation.functions.get('dispatchAcceptedContinuation').body.body[0];
  requireGuard(matches(branch.test, 'toLine') && matches(branch.consequent?.body.at(-1).argument, '{ ok: true }'), acceptance);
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
// A failed cleanup leaves the ticket as evidence. Never turn a live session
// into a launch failure, or replace a refusal with its cleanup error.
function releaseCrossing(home: Home, crossing: ReturnType<typeof ticket>): void {
  try { transaction([home.state], ([gate]) => crossing.release(gate!)); }
  catch { console.warn('[hsq] Cannot release task admission. Maintenance remains blocked.'); }
}

export function tryDispatch(target: Target): Permit | undefined {
  try { return dispatchPermit(target); } catch { return undefined; }
}

export function dispatchPermit({ home, store }: Target): Permit | undefined {
  const port = ports.get(store) ?? 0;
  const crossing = ticket('task', port);
  return transaction([home.state], ([gate]) => {
    if (gate!.attempt && (!port || gate!.attempt.port === port)) return;
    crossing.acquire(gate!);
    return { release: () => releaseCrossing(home, crossing) };
  });
}

export function beginArrival({ home, store }: Target) {
  const port = ports.get(store) ?? 0;
  const crossing = ticket('task', port);
  const attempt = requireState(() => transaction([home.state], ([gate]) => {
    crossing.acquire(gate!);
    if (gate!.attempt) gate!.db.exec('UPDATE gate SET revision=revision+1');
    return !port || gate!.attempt?.port === port ? gate!.attempt : undefined;
  }));
  const acceptance = randomUUID();
  const bound = new Map<string, AdmissionCommit>();
  let released = false;
  let pending = false;
  return {
    closed: !!attempt,
    bind(id: string, priorLive = false) {
      const current = bound.get(id);
      if (current) return current;
      const admission = { id, acceptance, ...(attempt ? { boundary: attempt.token } : {}), priorLive };
      const saved = requireState(() => (store as AdmissionReader).maintenance?.bindAdmission?.(admission));
      const result = saved ?? (() => {
        const expectedAcceptance = requireState(() => (store as AdmissionReader).maintenance?.admissionOrder(id)?.acceptance);
        return { ...admission, ...(expectedAcceptance ? { expectedAcceptance } : {}) };
      })();
      bound.set(id, result);
      return result;
    },
    checkpoint(id: string, commit: (admission: AdmissionCommit) => void, priorLive = false) {
      const admission = this.bind(id, priorLive);
      pending = true;
      checkpointArrival(store, id, () => {
        const persisted = requireState(() => (store as AdmissionReader).maintenance?.admissionOrder(id));
        if (persisted?.acceptance !== admission.acceptance) {
          commit(admission);
        } else if (persisted.boundary !== admission.boundary || persisted.priorLive !== admission.priorLive) {
          throw new MaintenanceStateUnavailable(new Error('Conflicting admission retry'));
        }
        this.accepted(id, priorLive);
        pending = false;
        this.release();
      });
    },
    reject(id: string) {
      const admission = bound.get(id);
      if (admission) (store as AdmissionReader).maintenance?.discardAdmission?.(admission);
      pending = false;
      this.release();
    },
    accepted(id: string, priorLive = false) {
      transaction([home.state], ([gate]) => {
        gate!.db.prepare('DELETE FROM queue_order WHERE id=? AND acceptance<>?').run(id, acceptance);
        gate!.db.prepare('INSERT OR IGNORE INTO queue_order(id,acceptance) VALUES(?,?)').run(id, acceptance);
        if (!attempt || !gate!.attempt) return;
        verify(gate!, attempt);
        gate!.db.prepare('DELETE FROM arrivals WHERE id=? AND boundary<>?').run(id, attempt.token);
        gate!.db.prepare('INSERT INTO arrivals(id,prior,boundary) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET prior=excluded.prior,boundary=excluded.boundary')
          .run(id, priorLive ? 'live' : null, attempt.token);
      });
    },
    release() {
      if (released || pending) return;
      releaseCrossing(home, crossing);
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
    const permit = tryDispatch(target);
    if (permit) return permit;
  }
}

`);
  for (const [id, fn] of policy.functions) requireGuard(same(source.functions.get(id), fn), id);
}
