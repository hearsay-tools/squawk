import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkRule, ruleCases } from './ast-rule.testkit.ts';
import { DELEGATION_ROOT_ROLE_EXEMPT_FILES, delegationRootRoleOutsideRights } from './delegation-root-role-outside-rights.ts';
import { repoRoot } from './source-rule.ts';

ruleCases(delegationRootRoleOutsideRights, {
  file: 'packages/cezar/src/workflows/run/fixture.ts',
  valid: [
    'isFamilyRecord(run)',
    'isRootTask(run)',
    'hasWorkers(run)',
    'receiptsOf(run)',
    'conversationOf(run)',
    'finishing(run)',
    'historyDeleting(run)',
    'familyRecordIdOf(run)',
    "run.delegation?.role === 'worker'",
    "run.delegation?.role !== 'worker'",
    "run.delegation?.role === 'invalid'",
    "definition?.parseMode === 'root'",
    "decision.action === 'root'",
    "switch (decision.action) { case 'root': break; }",
    "const delegation = { role: 'root', permissions: [], receipts: [] }",
    "type RootDelegation = Extract<DelegationState, { role: 'root' }>",
    'role === targetRole',
  ],
  invalid: [
    "run.delegation?.role === 'root'",
    "run.delegation?.role !== 'root'",
    "run.delegation.role === 'root'",
    "delegation?.role === 'root'",
    "delegation.role !== 'root'",
    "'root' === run.delegation?.role",
    "'root' !== delegation.role",
    "role === 'root'",
    "role !== 'root'",
    "role == 'root'",
    "role != 'root'",
    "run.delegation?.['role'] === 'root'",
    "run.delegation!.role === ('root' as const)",
    'run.delegation?.role === `root`',
    "run.delegationRole === 'root'",
    "delegationRole !== 'root'",
    "switch (run.delegation?.role) { case 'root': break; }",
    "switch (role) { case 'root': break; case 'worker': break; }",
  ],
});

describe('delegation-root-role-outside-rights scope and exemptions', () => {
  it('applies to cezar runtime files and skips owner, exemptions, tests, testkits, and web files', () => {
    expect(delegationRootRoleOutsideRights.applies('packages/cezar/src/workflows/run/launch-context.ts')).toBe(true);
    expect(delegationRootRoleOutsideRights.applies('packages/cezar/src/runs/task-rights.ts')).toBe(false);
    expect(delegationRootRoleOutsideRights.applies('packages/cezar/src/runs/task-rights.test.ts')).toBe(false);
    expect(delegationRootRoleOutsideRights.applies('packages/cezar/src/workflows/waits.testkit.ts')).toBe(false);
    expect(delegationRootRoleOutsideRights.applies('packages/web/src/routes/task.tsx')).toBe(false);
  });

  it.each(DELEGATION_ROOT_ROLE_EXEMPT_FILES)('exempted file %s still contains a guarded root-role check', (file) => {
    const probe = { ...delegationRootRoleOutsideRights, applies: () => true };
    const source = readFileSync(join(repoRoot, file), 'utf8');
    expect(checkRule(probe, file, source).length).toBeGreaterThan(0);
  });
});
