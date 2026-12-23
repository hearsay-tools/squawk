import { child, children, nameOf, stringOf, type AstRule, type EsNode } from './ast-rule.ts';
import { staticMember, unwrap, unwrapAccess } from './owner-rule.ts';

/**
 * Guard against raw `delegation.role === 'root'` / `!== 'root'` comparisons outside
 * `packages/cezar/src/runs/task-rights.ts` (hearsay-tools/squawk#5762). Every lone task becomes a
 * `root` once its first session is provisioned, so raw role checks drift between lone root tasks
 * and worker-owning families. Read root/family state through `task-rights.ts` predicates instead.
 */

const MESSAGE =
  "Read root/family delegation state through packages/cezar/src/runs/task-rights.ts instead of comparing delegation.role to 'root' (hearsay-tools/squawk#5762): " +
  'use `isFamilyRecord`, `isRootTask`, `hasWorkers`, `receiptsOf`, `conversationOf`, `finishing`, `historyDeleting`, or `familyRecordIdOf`. ' +
  "Raw `role === 'root'` checks drift across lone root tasks and worker-owning families.";

const EQUALITY = /^(===|!==|==|!=)$/;

/** Files legitimately exempted from this rule, with their reasons. Tested for staleness in unit tests. */
export const DELEGATION_ROOT_ROLE_EXEMPT_FILES: readonly string[] = [
  'packages/cezar/src/runs/task-rights.ts', // The owner of task role and family predicates.
  'packages/cezar/src/runs/branch-owners.ts', // Validates raw RunDelegationSummary parsed from SQLite summary JSON.
  'packages/cezar/src/runs/legacy-waits.ts', // Upgrades raw unparsed JSON rows from store schemas 6 and 7.
  'packages/cezar/src/runs/owned-run-create.ts', // Narrows delegationStateSchema.safeParse output before creating a worker.
  'packages/cezar/src/runs/project-run-connection.ts', // Reads raw JSON.parse row data from SQLite to extract retained worker IDs.
  'packages/cezar/src/runs/run-exits.ts', // Pinned vitest.setup.ts leaf module (vitest-setup-closure.test.ts); cannot import task-rights.ts at runtime.
  'packages/cezar/src/features/activity/read-model.ts', // Bundled feature outside feature-folder-escape baseline for runs/task-rights.ts.
];

const EXEMPT_SET: ReadonlySet<string> = new Set(DELEGATION_ROOT_ROLE_EXEMPT_FILES);

function unwrapParens(node: EsNode | undefined): EsNode | undefined {
  let current = node;
  while (current) {
    const next = unwrap(current);
    if (next?.type === 'ParenthesizedExpression') {
      current = child(next, 'expression');
      continue;
    }
    return next;
  }
  return undefined;
}

function rootRoleLiteral(node: EsNode | undefined): boolean {
  return stringOf(unwrapParens(node)) === 'root';
}

function roleRef(node: EsNode | undefined): boolean {
  let target = node;
  while (target?.type === 'ParenthesizedExpression') target = child(target, 'expression');
  target = unwrapAccess(target);
  const name = nameOf(target);
  return name === 'role' || name === 'delegationRole' || staticMember(target, 'role') || staticMember(target, 'delegationRole');
}

export const delegationRootRoleOutsideRights: AstRule = {
  name: 'delegation-root-role-outside-rights',
  description: "Read root/family delegation state through runs/task-rights.ts instead of raw role === 'root' checks (hearsay-tools/squawk#5762).",
  applies: (file) => /^packages\/cezar\/src\/.*\.tsx?$/.test(file)
    && !/\.(?:test|testkit)\.tsx?$/.test(file)
    && !EXEMPT_SET.has(file),
  create: (report) => ({
    BinaryExpression(node) {
      if (!EQUALITY.test(String(node.operator))) return;
      const left = child(node, 'left');
      const right = child(node, 'right');
      if ((roleRef(left) && rootRoleLiteral(right)) || (roleRef(right) && rootRoleLiteral(left))) {
        report(node, MESSAGE);
      }
    },
    SwitchStatement(node) {
      if (!roleRef(child(node, 'discriminant'))) return;
      for (const entry of children(node, 'cases')) {
        if (rootRoleLiteral(child(entry, 'test'))) report(entry, MESSAGE);
      }
    },
  }),
};
