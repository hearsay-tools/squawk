import { cockpitSource } from './screen-source.ts';
import { child, type AstRule, type AstContext, type EsNode } from './ast-rule.ts';
import { namedMember, sameBoundary } from './twin-syntax.ts';

function namedAccess(node: EsNode, name: string, context: AstContext): boolean {
  if (node.type === 'MemberExpression') return namedMember(node, name, context);
  const field = node.type === 'TSQualifiedName' ? 'right' : 'property';
  const property = child(node, field);
  return (property?.type === 'Identifier' || property?.type === 'JSXIdentifier') && context.sourceCode.getText(property) === name;
}

function ownedCapabilityAccess(node: EsNode, capabilities: readonly string[], context: AstContext): boolean {
  if (!capabilities.some((cap) => namedAccess(node, cap, context))) return false;
  const object = child(node, node.type === 'TSQualifiedName' ? 'left' : 'object');
  if (!object || !sameBoundary(node, object, 0, context)) return false;
  return ((object.type === 'Identifier' || object.type === 'JSXIdentifier') && context.sourceCode.getText(object) === 'capabilities')
    || namedAccess(object, 'capabilities', context);
}

function inTypeQuery(node: EsNode): boolean {
  let parent = node.parent;
  while (parent?.type === 'TSQualifiedName') parent = parent.parent;
  return parent?.type === 'TSTypeQuery';
}

/** Shared AST rule builder for `capabilities.<flag>` reads owned by `packages/web/src/lib/capabilities.ts`. */
export function createCapabilityReadRule(options: {
  name: string;
  description: string;
  capabilities: readonly string[];
  message: string;
}): AstRule {
  return {
    name: options.name,
    description: options.description,
    applies: (file) =>
      cockpitSource(file) && /\.tsx?$/.test(file)
      && file !== 'packages/web/src/lib/capabilities.ts' && !/\.(?:test|testkit)\.tsx?$/.test(file),
    create: (report, context) => ({
      MemberExpression(node) {
        if (ownedCapabilityAccess(node, options.capabilities, context)) report(node, options.message);
      },
      TSQualifiedName(node) {
        if (inTypeQuery(node) && child(node, 'left')?.type === 'Identifier' && ownedCapabilityAccess(node, options.capabilities, context)) {
          report(node, options.message);
        }
      },
      JSXMemberExpression(node) {
        if (ownedCapabilityAccess(node, options.capabilities, context)) report(node, options.message);
      },
    }),
  };
}

/**
 * Companion to `automations-capability-read-outside-owner`: `capabilities.reports`,
 * `capabilities.webhooks` and `capabilities.activity` must be read only through
 * `packages/web/src/lib/capabilities.ts` (hearsay-tools/squawk#4570, hearsay-tools/squawk#5313).
 */
export const capabilityReadOutsideOwner: AstRule = createCapabilityReadRule({
  name: 'capability-read-outside-owner',
  description: 'Ask packages/web/src/lib/capabilities.ts for reports/webhooks/activity availability (hearsay-tools/squawk#4570)',
  capabilities: ['reports', 'webhooks', 'activity'],
  message:
    'Ask the capability availability owner, packages/web/src/lib/capabilities.ts, instead of reading ' +
    '`capabilities.reports`, `capabilities.webhooks` or `capabilities.activity` directly. Use `useReportsAvailability()`, ' +
    '`useWebhooksAvailability()` or `useActivityAvailability()` and handle `unknown`, `available`, and `absent`; compare with `available` for a boolean. ' +
    'With a health payload, use `reportsAvailable(health)`, `webhooksAvailable(health)` or `activityAvailable(health)` ' +
    '(hearsay-tools/squawk#4570).',
});
