import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseSource } from './maintenance/source.mjs';
import { packageWriters, writerFiles } from './maintenance/packages.mjs';
import { recoveryDispatch, recoveryFiles } from './maintenance/recovery.mjs';

function guard(inputs, check, changes) {
  const read = file => readFileSync(new URL(`../packages/cezar/src/${file}`, import.meta.url), 'utf8');
  const files = new Map(inputs.map(file => [file, parseSource(file, read(file))]));
  check(files);
  for (const [file, before, after] of changes) {
    const code = read(file);
    const broken = code.replace(before, after);
    assert.notEqual(code, broken, before);
    const variant = new Map(files).set(file, parseSource(file, broken));
    assert.throws(() => check(variant), /package|maintenance/i, before);
  }
}

test('pending package sites still require exclusion before work and release after completion', () => {
  const cli = 'plugin/installer.ts';
  const manage = 'plugin-marketplace/manage/management.ts';
  const helper = 'core/maintenance-packages.ts';
  guard(writerFiles, packageWriters, [
    [helper, 'const permit = file', 'return restore(); const permit = file'],
    [helper, 'const activity = ticket', 'return { release() {} }; const activity = ticket'],
    [helper, 'activity.acquire(gate);', 'void gate;'],
    [cli, 'beginPackageActivity(home)', 'bypass(home)'],
    [cli, 'return await operation()', 'return operation()'],
    [cli, 'privateDirectory(home.installedPlugins);', 'activity.release(); privateDirectory(home.installedPlugins);'],
    [manage, 'beginPackageActivity(this.options.home)', 'bypass(this.options.home)'],
    [manage, '.finally(activity.release)', '.finally(noop)'],
    [manage, 'this.operation = operation;', 'activity.release(); this.operation = operation;'],
  ]);
  const backup = 'workspace/backup-cli.ts';
  guard(recoveryFiles, recoveryDispatch, [
    [backup, '() => store.restoreFile', 'store.restoreFile'],
    [backup, '() => store.restoreRecovery', 'store.restoreRecovery'],
  ]);
});

test('task entry, queue, wake and last dispatch gates cannot be skipped or reordered', async () => {
  const { taskProtection, protectedFiles } = await import('./maintenance/admission.mjs');
  const line = 'workflows/run/run-line.ts';
  const control = 'workflows/run/run-control.ts';
  const wake = 'workflows/run/wake-admission.ts';
  const session = 'workflows/run/session-runtime.ts';
  const admission = 'core/maintenance-admission.ts';
  guard(protectedFiles, taskProtection, [
    ['headless-run.ts', 'beginArrival({ home, store: {} })', 'noop()'],
    ['server/start-run-options.ts', 'beginArrival({ home: deps.home, store: project.store })', 'noop()'],
    ['server/task-actor-spawn.ts', 'const worker = project.store', 'arrival.release(); const worker = project.store'],
    ['features/automations/task-template.ts', 'options.store.maintenance.begin()', 'noop()'],
    ['features/automations/task-template.ts', 'store.maintenance.confirm(runId)', 'noop()'],
    ['runs/store.ts', 'beginRegisteredArrival(this)', 'noop()'],
    ['runs/store.ts', 'confirmArrival(this, id)', 'noop()'],
    ['runs/store.ts', 'this.persistence.bindAdmission(admission)', 'noop()'],
    ['runs/store.ts', 'this.persistence.discardAdmission(admission)', 'noop()'],
    [admission, 'return beginArrival({ home, store })', 'return noop()'],
    ['workflows/run.ts', 'arrival.checkpoint(runId', 'if (false) arrival.checkpoint(runId'],
    ['workflows/run.ts', 'this.#store.persistence.commitIndex', 'noop'],
    ['workflows/run.ts', 'store.maintenance.confirm(runId)', 'noop()'],
    ['workflows/run.ts', '() => arrival.bind(runId, priorLive)', '() => {}'],
    ['workflows/run.ts', 'arrival.reject(runId);', 'noop();'],
    ['workflows/run.ts', 'else arrival.reject(runId)', 'else noop()'],
    ['workflows/run/continuation-acceptance.ts', 'try { bindAdmission?.(); }', 'try { noop(); }'],
    ['workflows/run/continuation-acceptance.ts', 'bindAdmission?.();\n      this.context.store.move(runId, exit', 'this.context.store.move(runId, exit'],
    ['server/task-actor-spawn.ts', 'project.store.maintenance.confirm(existing.id)', 'noop()'],
    ['server/task-actor-spawn.ts', 'finally { project.manager.enqueueOwnedRun(worker.id); }', 'finally {} project.manager.enqueueOwnedRun(worker.id);'],
    ['server/task-actor-spawn.ts', 'arrival.bind(workspace.ownerRunId);', 'noop();'],
    ['server/task-actor-spawn.ts', 'if (!accepted) arrival.reject', 'if (accepted) arrival.reject'],
    ['server/task-actor-spawn.ts', 'undefined, { admission }', 'undefined, {}'],
    ['server/task-actor-spawn.ts', 'arrival.checkpoint(worker.id', 'if (false) arrival.checkpoint(worker.id'],
    ['server/task-actor-spawn.ts', 'try { arrival = beginArrival(project); }', 'try { arrival = noop(); }'],
    [control, 'id => arrival.bind(id)', 'id => noop(id)'],
    ['runs/store.ts', 'this.claims.releaseUnpublishedClaim(run.id);', 'noop();'],
    ['runs/store.ts', 'bindAdmission?.(run.id)', 'undefined'],
    ['runs/store.ts', 'const admission = bindAdmission', 'this.held.set(run.id, run); const admission = bindAdmission'],
    ['runs/store.ts', 'if (admission) this.persistence.discardAdmission(admission);', 'noop();'],
    [control, 'arrival.checkpoint(run.id', 'if (false) arrival.checkpoint(run.id'],
    [control, 'this.context.store.persistence.commitIndex', 'if (false) this.context.store.persistence.commitIndex'],
    ['server/task-actor-spawn.ts', 'return await serializedSpawn', 'return serializedSpawn'],
    [control, 'undefined, { admission }', 'undefined, {}'],
    ['workflows/run.ts', 'conversation, arrival.closed', 'conversation, false'],
    ['workflows/run/continuation-acceptance.ts', 'closed || this.shouldQueue', 'false || this.shouldQueue'],
    ['workflows/run/continuation-acceptance.ts', 'if (toLine) {', 'if (false) {'],
    [line, 'if (!permit)', 'if (false)'],
    [line, 'const permit = this.claimAdmission', 'this.queue.splice(next, 1); const permit = this.claimAdmission'],
    [line, 'const result = this.host.admitQueuedWaitWake', 'permit.release(); const result = this.host.admitQueuedWaitWake'],
    [wake, 'if (!permit) return;', 'if (permit) return;'],
    [wake, 'this.peers.line.admitWake(runId);', 'permit.release(); this.peers.line.admitWake(runId);'],
    [session, 'if (!permit) {', 'if (false) {'],
    [session, 'if (!permit) {\n      if (!this.context.disposed())', 'if (false) {\n      if (!this.context.disposed())'],
    [session, '() => state.liveSession.cancelled || this.context.disposed()', '() => this.context.disposed()'],
    [admission, 'release: () => releaseCrossing(home, crossing)', 'release: () => noop()'],
    [admission, 'try { return dispatchPermit(target); }', 'try { return fake; }'],
    ['workflows/run/step-loop.ts', 'if (!permit) break;', 'if (false) break;'],
    [admission, 'if (gate!.attempt &&', 'if (false &&'],
    [admission, 'closed: !!attempt', 'closed: false'],
    [admission, 'commit(admission);', 'noop();'],
    [admission, 'this.accepted(id, priorLive);', 'noop();'],
    [admission, 'if (released || pending)', 'if (released)'],
  ]);
});
