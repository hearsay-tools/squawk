import { compare } from './source.mjs';

// Advance in the delivery PR, not with a flag or an edit to the ledger. Remove
// an allowance and its ledger row together once the check observes the proof.
export const currentStep = '1A';
const steps = '1A 1B 1C 2A 2B 2C 2D 3A 3B 3C 3D 4A 4B 4C 5A 5B 5C'.split(' ');
const scopes = ['routes', 'admission', 'coverage'];

// Frozen 1A allowances. Never import discovered sites, cases or evidence here.
// This set must not grow when a new requirement or call site appears.
export const baseline = [];
function allow(scope, owner, due, ids) {
  for (const id of ids.trim().split(/\s+/)) baseline.push({ scope, id, owner, due });
}
allow('admission', 'Runtime', '2A', `
  package:workspace/backup-cli.ts:restoreBackup:store.restoreFile
  package:workspace/backup-cli.ts:restorePinnedRecovery:store.restoreRecovery
  package:server/plugin-marketplace-routes.ts:createPluginMarketplaceRoutes:management.start
  package:plugin-marketplace/manage/management.ts:outcome:this.run
  package:plugin/installer.ts:installPlugin:withPluginsLock
  package:plugin/installer.ts:updatePlugins:withPluginsLock
  package:plugin/installer.ts:removePlugin:withPluginsLock
  task:server/task-actor-spawn.ts:commitSupervisedRun:project.store.createOwnedRun
  task:workflows/run/run-control.ts:startRun:this.context.store.createRun
  task:workflows/run.ts:continueRun:this.#modules.continuationAcceptance.admitContinuation
  task:workflows/run/compose.ts:composeRunModules:host.runContinuation
  task:workflows/run/continuation-acceptance.ts:dispatchAcceptedContinuation:this.host.runContinuation
  task:workflows/run/run-control.ts:launchQueuedRun:this.facade.execute
  task:workflows/run/run-control.ts:launchQueuedRun:this.facade.runContinuation
  task:workflows/run/session-runtime.ts:spawnManagedSession:startManagedSession
  task:workflows/run/step-loop.ts:runWorkflowSteps:definition.execute
`);
allow('coverage', 'Web', '1B', `test:stable-default test:dev-missing test:dev-invalid test:dev-zero test:dev-one test:pins test:offline`);
allow('coverage', 'API', '1C', 'test:launch-capabilities test:stale-review');
allow('coverage', 'Web', '1C', 'test:hosts-ui');
allow('coverage', 'Runtime', '2A', 'test:admission-races test:package-lock test:queue test:busy test:unknown');
allow('coverage', 'Runtime', '2B', `test:direct-activation test:direct-grant test:direct-lock test:inspect test:duplicate test:lost-reply
  test:port-reuse test:ctrl-c test:interrupt-before test:kill-before test:interrupt-after test:kill-after test:invalid-handle
  test:close test:stop test:drain test:interrupted-twice`);
allow('coverage', 'Runtime', '2C', 'test:package-results');
allow('coverage', 'Runtime', '2D', `test:managed-activation test:managed-lock test:both-grants test:main-only test:target-only
  test:neither test:pause test:forget`);
allow('coverage', 'Platform', '3A', 'test:linux-service native:linux-service test:service-exit');
allow('coverage', 'Platform', '3B', 'test:macos-service native:macos-service');
allow('coverage', 'Platform', '3C', 'test:windows-service native:windows-service');
allow('coverage', 'Platform', '3D', 'test:migration native:migration');
allow('coverage', 'Release', '4A', 'test:signed-channels test:pr-snapshot test:moved-tag test:bad-signature');
allow('coverage', 'Release', '4B', `test:stage test:promote test:switch test:trial test:rollback test:full-disk test:old-node
  test:plugin-incompatible test:previous-home test:failed-trial test:rollback-refused test:recovery test:dev-locked test:flag-removal`);
allow('coverage', 'Release', '4C', 'test:independent-opt-in test:follow-after-commit');
allow('coverage', 'Campaign', '5A', 'test:delegation');
allow('coverage', 'Campaign', '5B', 'test:windows-ssh native:windows-ssh');
allow('coverage', 'Campaign', '5C', 'test:mixed-peers test:unowned-guidance');

// Only these original cells have both proofs outstanding. Split a row when
// evidence arrives; there is no fallback for extra OSes, actions or channels.
const outstanding = `
terminal/direct/install-plugin terminal/direct/update-plugin terminal/direct/remove-plugin terminal/direct/restart terminal/direct/guidance
terminal/hosted/install-plugin terminal/hosted/update-plugin terminal/hosted/remove-plugin terminal/hosted/restart terminal/hosted/guidance
terminal/ssh/install-plugin terminal/ssh/update-plugin terminal/ssh/remove-plugin terminal/ssh/guidance
service/direct/install-plugin service/direct/update-plugin service/direct/remove-plugin service/direct/restart service/direct/update
service/hosted/install-plugin service/hosted/update-plugin service/hosted/remove-plugin service/hosted/restart service/hosted/update
service/ssh/install-plugin service/ssh/update-plugin service/ssh/remove-plugin service/ssh/restart service/ssh/update
managed/ssh/install-plugin managed/ssh/update-plugin managed/ssh/remove-plugin managed/ssh/restart managed/ssh/update`;
for (const path of outstanding.trim().split(/\s+/)) {
  for (const os of ['linux', 'windows', 'macos']) {
    const cell = `${os}/${path}`;
    allow('coverage', 'Campaign', '5C', `test:${cell}/stable test:${cell}/nightly test:${cell}/dev
      native:${cell}/stable native:${cell}/nightly native:${cell}/dev`);
  }
}

function index(rows) {
  if (!Array.isArray(rows)) throw new Error('expected an array of gaps');
  const map = new Map();
  for (const row of rows) {
    if (!row || Object.keys(row).sort().join() !== 'due,id,owner,scope' || !scopes.includes(row.scope) ||
      !steps.includes(row.due) || ![row.id, row.owner].every(v => typeof v === 'string' && /^\S{1,200}$/.test(v))) {
      throw new Error('malformed gap');
    }
    const key = `${row.scope}:${row.id}`;
    if (map.has(key)) throw new Error(`duplicate gap: ${key}`);
    map.set(key, row);
  }
  return map;
}

export function reconcile(scope, step, missing, approved, records) {
  if (!steps.includes(step) || !scopes.includes(scope)) throw new Error('unknown step or scope');
  const allowed = index(approved);
  const ledger = index(records);
  const errors = compare(ledger.keys(), allowed.keys(), 'gap record');
  const active = [];
  for (const [key, row] of allowed) {
    const record = ledger.get(key);
    if (record?.owner !== row.owner || record?.due !== row.due) errors.push(`unapproved owner or deadline: ${key}`);
    if (row.scope !== scope) continue;
    active.push(row);
    if (steps.indexOf(step) >= steps.indexOf(row.due)) errors.push(`due ${row.due}: ${key} (${row.owner})`);
  }
  errors.push(...compare(missing, active.map(r => r.id), `${scope} gap`));
  if (errors.length) throw new Error(errors.slice(0, 20).join('\n'));
  return [`${active.length} gaps`, ...active.map(r => `${r.id} — ${r.owner} due ${r.due}`)].join('\n');
}
