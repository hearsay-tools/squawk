import { child, type AstRule, type AstContext, type EsNode } from './ast-rule.ts';
import { namedMember, sameBoundary } from './twin-syntax.ts';

/**
 * Companion to `automations-capability-read-outside-owner`: `capabilities.reports` and
 * `capabilities.webhooks` must be read only through `packages/web/src/lib/capabilities.ts`
 * (hearsay-tools/squawk#4570).
 */
const MESSAGE =
  'Ask the capability availability owner, packages/web/src/lib/capabilities.ts, instead of reading ' +
  '`capabilities.reports` or `capabilities.webhooks` directly (`useReportsAvailable()`, ' +
  '`reportsAvailable(health)`, `useWebhooksAvailable()`, `webhooksAvailable(health)`) ' +
  '(hearsay-tools/squawk#4570).';

const OWNED_CAPABILITIES = ['reports', 'webhooks'] as const;

function namedAccess(node: EsNode, name: string, context: AstContext): boolean {
  if (node.type === 'MemberExpression') return namedMember(node, name, context);
  const field = node.type === 'TSQualifiedName' ? 'right' : 'property';
  const property = child(node, field);
  return (property?.type === 'Identifier' || property?.type === 'JSXIdentifier') && context.sourceCode.getText(property) === name;
}

function ownedCapabilityAccess(node: EsNode, context: AstContext): boolean {
  if (!OWNED_CAPABILITIES.some((cap) => namedAccess(node, cap, context))) return false;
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

export const capabilityReadOutsideOwner: AstRule = {
  name: 'capability-read-outside-owner',
  description: 'Ask packages/web/src/lib/capabilities.ts for reports/webhooks availability (hearsay-tools/squawk#4570)',
  applies: (file) =>
    file.startsWith('packages/web/src/') && /\.tsx?$/.test(file)
    && file !== 'packages/web/src/lib/capabilities.ts' && !/\.(?:test|testkit)\.tsx?$/.test(file),
  create: (report, context) => ({
    MemberExpression(node) {
      if (ownedCapabilityAccess(node, context)) report(node, MESSAGE);
    },
    TSQualifiedName(node) {
      if (inTypeQuery(node) && child(node, 'left')?.type === 'Identifier' && ownedCapabilityAccess(node, context)) report(node, MESSAGE);
    },
    JSXMemberExpression(node) {
      if (ownedCapabilityAccess(node, context)) report(node, MESSAGE);
    },
  }),
};
