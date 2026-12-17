import { posix } from 'node:path';
import { child, children, nameOf, stringOf, type AstRule, type EsNode, type Report, type Visitors } from './ast-rule.ts';
import { unwrap } from './ast-syntax.ts';
import { IMPORT_NODE_TYPES } from './layer-import.ts';

/**
 * Cockpit source in `packages/web/src` must not hardcode Reports-feature or Automations names
 * (ADR 0084, spec 2026-12-16-embedded-cockpit-places §7, hearsay-tools/squawk#5463).
 *
 * Scope: all non-test, non-testkit `.ts`/`.tsx` files under `packages/web/src/` (excluding
 * `*.test.*`, `*.spec.*`, `*.testkit.*`, and `packages/web/src/test/**`).
 *
 * The rule targets exact imports, capabilities, API/route paths, live topics, workspace events,
 * and feature identifiers — never the bare English word `report`, so core HTML report files
 * (`report-reader.tsx`, `report-cards.tsx`, `html-report-frame.tsx`, `/tasks/:id/report*`),
 * `webhook.report`, and `prompt-templates.ts`'s `'create-automation'` migration drop stay clean.
 */
const WEB_SRC = 'packages/web/src/';
const TEST_OR_TESTKIT = /\.(?:test|spec|testkit)\.[cm]?[jt]sx?$/;

const BLOCKED_PACKAGE_IMPORT = new RegExp(
  '^(?:'
  + '@open-mercato/cezar-(?:api-client/contract|contract)/(?:automation[^/]*|reports(?:-constants)?)'
  + '|@open-mercato/cezar-api-client/(?:automations|reports)-routes'
  + '|@/api/reports(?:-live)?'
  + ')(?:\\.[cm]?[jt]sx?)?$',
);

const BLOCKED_RELATIVE_IMPORT = new RegExp(
  '^(?:'
  + 'packages/web/src/api/reports(?:-live)?'
  + '|packages/contract/src/(?:automation[^/]*|reports(?:-constants)?)'
  + '|packages/api-client/src/contract/(?:automation[^/]*|reports(?:-constants)?)'
  + '|packages/api-client/src/(?:automations|reports)-routes'
  + ')$',
);

const BLOCKED_IMPORT_NAMES = new Set(['AutomationsAppType', 'ReportsAppType']);
const BLOCKED_CAPABILITIES = new Set(['automations', 'reports']);
const CAPABILITY_HOOKS = new Set(['useCapabilityAvailability', 'useCapabilityAvailable']);

const BLOCKED_IDENTIFIERS = new Set([
  'automationId',
  'automationTrigger',
  'isAutomationTask',
  'automationsAvailable',
  'useAutomationsAvailability',
  'useAutomationsAvailable',
  'reportsAvailable',
  'reportsAvailability',
  'useReportsAvailability',
]);

const BLOCKED_PATHS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: '/automations', pattern: /\/automations(?:\/|[?#\0]|$)/ },
  { label: '/automation-log', pattern: /\/automation-log(?:\/|[?#\0]|$)/ },
  { label: '/automation-checks', pattern: /\/automation-checks(?:\/|[?#\0]|$)/ },
  { label: '/reports', pattern: /\/reports(?:\/|[?#\0]|$)/ },
];

const REASON = 'Use embedded cockpit places or plugin screens instead (ADR 0084, hearsay-tools/squawk#5463).';

export const applies = (file: string): boolean =>
  file.startsWith(WEB_SRC)
  && /\.[cm]?tsx?$/.test(file)
  && !file.startsWith(`${WEB_SRC}test/`)
  && !TEST_OR_TESTKIT.test(file);

function staticString(node: EsNode | undefined): string | undefined {
  const expr = unwrap(node);
  if (!expr) return undefined;
  const direct = stringOf(expr);
  if (direct !== undefined) return direct;
  if (expr.type === 'BinaryExpression' && expr.operator === '+') {
    const left = staticString(child(expr, 'left'));
    const right = staticString(child(expr, 'right'));
    return left !== undefined && right !== undefined ? left + right : undefined;
  }
  return undefined;
}

function memberKey(node: EsNode): string | undefined {
  if (node.type !== 'MemberExpression') return undefined;
  return node.computed ? staticString(child(node, 'property')) : nameOf(child(node, 'property'));
}

function propKey(prop: EsNode): string | undefined {
  const key = child(prop, 'key');
  if (!key) return undefined;
  return prop.computed ? staticString(key) : (nameOf(key) ?? stringOf(key));
}

function jsxName(node: EsNode | undefined): string | undefined {
  return node?.type === 'JSXIdentifier' && typeof node.name === 'string' ? node.name : undefined;
}

function isCapabilitiesObject(node: EsNode | undefined): boolean {
  const expr = unwrap(node);
  if (!expr) return false;
  if (expr.type === 'Identifier') return nameOf(expr) === 'capabilities';
  if (expr.type === 'JSXIdentifier') return jsxName(expr) === 'capabilities';
  if (expr.type === 'MemberExpression') return memberKey(expr) === 'capabilities';
  if (expr.type === 'JSXMemberExpression') return jsxName(child(expr, 'property')) === 'capabilities';
  if (expr.type === 'TSQualifiedName') return nameOf(child(expr, 'right')) === 'capabilities';
  if (expr.type === 'LogicalExpression' && (expr.operator === '??' || expr.operator === '||')) {
    return isCapabilitiesObject(child(expr, 'left'));
  }
  return false;
}

function extractImportSource(node: EsNode): string | undefined {
  if (node.type === 'TSImportEqualsDeclaration') {
    const ref = child(node, 'moduleReference');
    return ref?.type === 'TSExternalModuleReference' ? stringOf(child(ref, 'expression')) : undefined;
  }
  if (node.type === 'TSImportType') {
    const source = child(node, 'source') ?? child(node, 'argument');
    if (!source) return undefined;
    return source.type === 'TSLiteralType' ? stringOf(child(source, 'literal')) : stringOf(source);
  }
  if (node.type === 'ImportExpression') return staticString(child(node, 'source'));
  return stringOf(child(node, 'source'));
}

function isBlockedImportSource(file: string, specifier: string): boolean {
  if (BLOCKED_PACKAGE_IMPORT.test(specifier)) return true;
  if (!specifier.startsWith('.')) return false;
  const resolved = posix.join(posix.dirname(file), specifier).replace(/\.[cm]?[jt]sx?$/, '');
  return BLOCKED_RELATIVE_IMPORT.test(resolved);
}

function blockedQualifierName(node: EsNode | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === 'Identifier') {
    const name = nameOf(node);
    return name && BLOCKED_IMPORT_NAMES.has(name) ? name : undefined;
  }
  if (node.type === 'TSQualifiedName') {
    return blockedQualifierName(child(node, 'right')) ?? blockedQualifierName(child(node, 'left'));
  }
  return undefined;
}

function checkImportSpecifiers(node: EsNode, report: Report): void {
  if (node.type === 'TSImportType') {
    const name = blockedQualifierName(child(node, 'qualifier'));
    if (name) report(node, `Cockpit source must not import \`${name}\`. ${REASON}`);
    return;
  }
  for (const spec of children(node, 'specifiers')) {
    const first = child(spec, spec.type === 'ImportSpecifier' ? 'imported' : 'local');
    const second = child(spec, spec.type === 'ImportSpecifier' ? 'local' : 'exported');
    const bad = [nameOf(first) ?? stringOf(first), nameOf(second) ?? stringOf(second)]
      .find((name): name is string => name !== undefined && BLOCKED_IMPORT_NAMES.has(name));
    if (bad) report(spec, `Cockpit source must not import \`${bad}\`. ${REASON}`);
  }
}

function checkCapabilitiesPattern(pattern: EsNode | undefined, report: Report): void {
  if (pattern?.type !== 'ObjectPattern') return;
  for (const prop of children(pattern, 'properties')) {
    if (prop.type !== 'Property') continue;
    const key = propKey(prop);
    if (key && BLOCKED_CAPABILITIES.has(key)) {
      report(prop, `Cockpit source must not destructure \`capabilities.${key}\`. ${REASON}`);
    }
  }
}

function isImportSourceLiteral(node: EsNode): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === 'ImportDeclaration' || parent.type === 'ExportAllDeclaration'
    || parent.type === 'ExportNamedDeclaration' || parent.type === 'ImportExpression') {
    return child(parent, 'source') === node;
  }
  if (parent.type === 'TSExternalModuleReference') return child(parent, 'expression') === node;
  if (parent.type === 'TSImportType') return child(parent, 'source') === node || child(parent, 'argument') === node;
  if (parent.type === 'TSLiteralType' && parent.parent?.type === 'TSImportType') return true;
  if (parent.type === 'CallExpression' && nameOf(unwrap(child(parent, 'callee'))) === 'require') {
    return children(parent, 'arguments')[0] === node;
  }
  return false;
}

function checkFeatureText(node: EsNode, text: string, exact: string | undefined, report: Report): void {
  if (exact === 'automation-change') {
    report(node, `Cockpit source must not hardcode workspace event \`'automation-change'\`. ${REASON}`);
    return;
  }
  if (text.includes('reports:project:')) {
    report(node, `Cockpit source must not hardcode live topic \`reports:project:\`. ${REASON}`);
    return;
  }
  for (const { label, pattern } of BLOCKED_PATHS) {
    if (pattern.test(text)) {
      report(node, `Cockpit source must not hardcode feature path \`${label}\`. ${REASON}`);
      return;
    }
  }
}

function checkCallExpression(node: EsNode, file: string, report: Report): void {
  const callee = unwrap(child(node, 'callee'));
  const args = children(node, 'arguments');
  if (!callee || args.length === 0) return;
  const callName = callee.type === 'Identifier' ? nameOf(callee) : memberKey(callee);
  if (callName === 'require' && callee.type === 'Identifier') {
    const spec = staticString(args[0]);
    if (spec && isBlockedImportSource(file, spec)) {
      report(node, `Cockpit source must not import \`${spec}\`. ${REASON}`);
    }
    return;
  }
  if (callName && CAPABILITY_HOOKS.has(callName)) {
    const cap = staticString(args[0]);
    if (cap && BLOCKED_CAPABILITIES.has(cap)) {
      report(node, `Cockpit source must not check capability \`${cap}\` via \`${callName}\`. ${REASON}`);
    }
  }
}

function isDuplicateIdentifier(node: EsNode, name: string): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === 'Property' && parent.shorthand && child(parent, 'value') === node) return true;
  if (parent.type === 'ImportSpecifier' && child(parent, 'local') === node && nameOf(child(parent, 'imported')) === name) {
    return true;
  }
  if (parent.type === 'ExportSpecifier' && child(parent, 'exported') === node && nameOf(child(parent, 'local')) === name) {
    return true;
  }
  return false;
}

function tsIndexedString(node: EsNode | undefined): string | undefined {
  return node?.type === 'TSLiteralType' ? stringOf(child(node, 'literal')) : undefined;
}

export function noPluginFeatureInCockpitVisitors(report: Report, file: string): Visitors {
  const checkImport = (node: EsNode) => {
    const spec = extractImportSource(node);
    if (spec && isBlockedImportSource(file, spec)) {
      report(node, `Cockpit source must not import \`${spec}\`. ${REASON}`);
      return;
    }
    checkImportSpecifiers(node, report);
  };

  return {
    ...Object.fromEntries(IMPORT_NODE_TYPES.map(type => [type, checkImport])),

    CallExpression: node => checkCallExpression(node, file, report),

    MemberExpression(node) {
      const key = memberKey(node);
      if (!key) return;
      if (BLOCKED_CAPABILITIES.has(key) && isCapabilitiesObject(child(node, 'object'))) {
        report(node, `Cockpit source must not read \`capabilities.${key}\`. ${REASON}`);
        return;
      }
      if (node.computed && BLOCKED_IDENTIFIERS.has(key)) {
        report(node, `Cockpit source must not access plugin feature field \`${key}\`. ${REASON}`);
      }
    },

    JSXMemberExpression(node) {
      const key = jsxName(child(node, 'property'));
      if (key && BLOCKED_CAPABILITIES.has(key) && isCapabilitiesObject(child(node, 'object'))) {
        report(node, `Cockpit source must not read \`capabilities.${key}\`. ${REASON}`);
      }
    },

    TSQualifiedName(node) {
      const key = nameOf(child(node, 'right'));
      if (key && BLOCKED_CAPABILITIES.has(key) && isCapabilitiesObject(child(node, 'left'))) {
        report(node, `Cockpit source must not read \`capabilities.${key}\`. ${REASON}`);
      }
    },

    TSIndexedAccessType(node) {
      const key = tsIndexedString(child(node, 'indexType'));
      if (!key) return;
      if (BLOCKED_IDENTIFIERS.has(key)) {
        report(node, `Cockpit source must not access plugin feature field \`${key}\`. ${REASON}`);
        return;
      }
      const obj = child(node, 'objectType');
      if (BLOCKED_CAPABILITIES.has(key) && obj?.type === 'TSIndexedAccessType' && tsIndexedString(child(obj, 'indexType')) === 'capabilities') {
        report(node, `Cockpit source must not read \`capabilities.${key}\`. ${REASON}`);
      }
    },

    VariableDeclarator(node) {
      if (isCapabilitiesObject(child(node, 'init'))) checkCapabilitiesPattern(child(node, 'id'), report);
    },

    AssignmentExpression(node) {
      if (isCapabilitiesObject(child(node, 'right'))) checkCapabilitiesPattern(child(node, 'left'), report);
    },

    Property(node) {
      const key = propKey(node);
      if (!key) return;
      if (node.parent?.type === 'ObjectPattern' && key === 'capabilities') {
        const val = child(node, 'value');
        const target = val?.type === 'AssignmentPattern' ? child(val, 'left') : val;
        checkCapabilitiesPattern(target, report);
      }
      if ((node.computed || child(node, 'key')?.type === 'Literal') && BLOCKED_IDENTIFIERS.has(key)) {
        report(node, `Cockpit source must not reference plugin feature field \`${key}\`. ${REASON}`);
      }
    },

    Identifier(node) {
      const name = nameOf(node);
      if (!name || !BLOCKED_IDENTIFIERS.has(name) || isDuplicateIdentifier(node, name)) return;
      report(node, `Cockpit source must not reference plugin feature identifier \`${name}\`. ${REASON}`);
    },

    Literal(node) {
      if (typeof node.value !== 'string' || isImportSourceLiteral(node)) return;
      checkFeatureText(node, node.value, node.value, report);
    },

    TemplateLiteral(node) {
      if (isImportSourceLiteral(node)) return;
      const quasis = children(node, 'quasis');
      const parts = quasis.map(q => {
        const value = q.value as { cooked?: unknown; raw?: unknown } | undefined;
        return typeof value?.cooked === 'string' ? value.cooked : (typeof value?.raw === 'string' ? value.raw : '');
      });
      const text = parts.join('\0');
      const exact = children(node, 'expressions').length === 0 ? parts[0] : undefined;
      checkFeatureText(node, text, exact, report);
    },
  };
}

export const noPluginFeatureInCockpit: AstRule = {
  name: 'no-plugin-feature-in-cockpit',
  description: 'Cockpit source in packages/web/src must not hardcode Reports-feature or Automations names (ADR 0084, hearsay-tools/squawk#5463).',
  applies,
  create: (report, { file }) => noPluginFeatureInCockpitVisitors(report, file),
};
