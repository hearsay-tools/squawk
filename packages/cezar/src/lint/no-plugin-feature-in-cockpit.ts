import { posix } from 'node:path';
import { child, children, nameOf, stringOf, type AstRule, type EsNode, type Report, type Visitors } from './ast-rule.ts';
import { unwrap } from './ast-syntax.ts';
import { IMPORT_NODE_TYPES, importSpecifier } from './layer-import.ts';

/**
 * Cockpit source in `packages/web/src` must not hardcode Reports, Automations or Webhooks names
 * (ADR 0084, spec 2026-12-16-embedded-cockpit-places §7, hearsay-tools/squawk#5463, hearsay-tools/squawk#5498).
 *
 * Scope: all non-test, non-testkit `.ts`/`.tsx` files under `packages/web/src/` (excluding
 * `*.test.*`, `*.spec.*`, `*.testkit.*`, and `packages/web/src/test/**`).
 *
 * The rule targets exact imports (including barrel feature symbols), capabilities (including local
 * aliases), API/route paths, live topics, workspace events, exact feature ID literals, static `+`
 * concatenations, and feature identifiers — never the bare English word `report`, so core HTML
 * report files (`report-reader.tsx`, `report-cards.tsx`, `html-report-frame.tsx`, `reportTitle`,
 * `/tasks/:id/report*`), and `prompt-templates.ts`'s `'create-automation'`
 * migration drop stay clean.
 */
const WEB_SRC = 'packages/web/src/';
const TEST_OR_TESTKIT = /\.(?:test|spec|testkit)\.[cm]?[jt]sx?$/;

const BLOCKED_PACKAGE_IMPORT = new RegExp(
  '^(?:'
  + '@open-mercato/cezar-(?:api-client/contract|contract)/(?:automation[^/]*|reports(?:-constants)?)'
  + '|@open-mercato/cezar-api-client/(?:automations|reports|webhooks)-routes'
  + '|@/api/reports(?:-live)?'
  + ')(?:\\.[cm]?[jt]sx?)?$',
);

const BLOCKED_RELATIVE_IMPORT = new RegExp(
  '^(?:'
  + 'packages/web/src/api/reports(?:-live)?'
  + '|packages/contract/src/(?:automation[^/]*|reports(?:-constants)?)'
  + '|packages/api-client/src/contract/(?:automation[^/]*|reports(?:-constants)?)'
  + '|packages/api-client/src/(?:automations|reports|webhooks)-routes'
  + ')$',
);

const WEBHOOK_MODULE = /^(?:@|packages\/web\/src)\/(?:lib\/webhook|routes\/(?:settings\/webhooks.*|task-thread\/handoff-action))$/;

const BLOCKED_BARREL_PACKAGES = new Set([
  '@open-mercato/cezar-api-client',
  '@open-mercato/cezar-contract',
]);
const BLOCKED_BARREL_RELATIVE = /^packages\/(?:api-client|contract)\/src(?:\/index)?$/;
const CONTRACT_SUBPATH_PACKAGE = /^@open-mercato\/cezar-(?:api-client\/contract|contract)\//;
const CONTRACT_SUBPATH_RELATIVE = /^packages\/(?:api-client\/src\/contract|contract\/src)\//;

const BLOCKED_IMPORT_NAMES = new Set([
  'AutomationsAppType',
  'ReportsAppType',
  'WebhooksAppType',
  'AutomationsRoutesSchema',
  'ReportsRoutesSchema',
  'WebhooksRoutesSchema',
  'NotifyRunInput',
  'notifyRunInputSchema',
]);
const BLOCKED_BARREL_EXACT = new Set([
  'Report',
  'reportSchema',
  'ReportVersions',
  'findReportById',
  'OnceStatus',
  'onceStatusSchema',
  'StoredOnceScheduleDefinition',
  'storedIsOnceSchedule',
]);
const BLOCKED_CAPABILITIES = new Set(['automations', 'reports', 'webhooks']);
const BLOCKED_FEATURE_IDS = new Set(['automations', 'automation', 'reports', 'webhooks']);
const WEBHOOK_MEMBER_KEYS = new Set(['webhooks', 'webhook', 'agent-webhooks']);
const CARD_NOTIFY_POLICIES = new Set(['always', 'while-open', 'never']);
const CAPABILITY_HOOKS = new Set(['useCapabilityAvailability', 'useCapabilityAvailable']);

const SCOPE_NODES = ['BlockStatement', 'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'CatchClause'] as const;
const WRAPPER_TYPES = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
  'ParenthesizedExpression',
  'ChainExpression',
  'TSInstantiationExpression',
]);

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
  'webhooksAvailable', 'useWebhooksAvailability', 'useNotifyRun', 'notifyRun', 'useNotifyWebhook',
  'taskWebhooks', 'webhookLabel', 'webhookNames', 'ProjectWebhooksField', 'NotifyingStatus', 'HandoffDialog',
]);

const isBlockedIdentifier = (name: string) => BLOCKED_IDENTIFIERS.has(name) || name.startsWith('webhooksAvailability');

const BLOCKED_PATHS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: '/automations', pattern: /\/automations(?:\/|[?#\0]|$)/ },
  { label: '/automation-log', pattern: /\/automation-log(?:\/|[?#\0]|$)/ },
  { label: '/automation-checks', pattern: /\/automation-checks(?:\/|[?#\0]|$)/ },
  { label: '/webhooks', pattern: /\/webhooks(?:\/|[?#\0]|$)/ },
  { label: '/webhook/test', pattern: /\/webhook\/test(?:\/|[?#\0]|$)/ },
  { label: '/agent-webhooks', pattern: /\/agent-webhooks(?:\/|[?#\0]|$)/ },
  { label: '/notify', pattern: /\/notify(?:\/|[?#\0]|$)/ },
  { label: '/reports', pattern: /\/reports(?:\/|[?#\0]|$)/ },
];

const REASON = 'Use embedded cockpit places or plugin screens instead (ADRs 0084 and 0085, hearsay-tools/squawk#5512).';

type AliasPredicate = (name: string) => boolean;
type BindingKind = 'capabilities' | 'barrel' | 'other';

export const applies = (file: string): boolean =>
  file.startsWith(WEB_SRC)
  && /\.[cm]?tsx?$/.test(file)
  && !file.startsWith(`${WEB_SRC}test/`)
  && !TEST_OR_TESTKIT.test(file);

function collectBindingNames(pattern: EsNode | undefined, out: string[]): void {
  if (!pattern) return;
  if (pattern.type === 'Identifier') {
    const name = nameOf(pattern);
    if (name) out.push(name);
    return;
  }
  if (pattern.type === 'AssignmentPattern') { collectBindingNames(child(pattern, 'left'), out); return; }
  if (pattern.type === 'RestElement') { collectBindingNames(child(pattern, 'argument'), out); return; }
  if (pattern.type === 'TSParameterProperty') { collectBindingNames(child(pattern, 'parameter'), out); return; }
  if (pattern.type === 'ObjectPattern') {
    for (const prop of children(pattern, 'properties')) {
      collectBindingNames(prop.type === 'RestElement' ? prop : child(prop, 'value'), out);
    }
    return;
  }
  if (pattern.type === 'ArrayPattern') {
    for (const element of children(pattern, 'elements')) collectBindingNames(element, out);
  }
}

function createBindingTracker() {
  const scopes: Map<string, BindingKind>[] = [new Map()];
  const current = () => scopes[scopes.length - 1]!;
  const declare = (name: string, kind: BindingKind) => { current().set(name, kind); };
  const declarePattern = (pattern: EsNode | undefined, kind: BindingKind) => {
    const names: string[] = [];
    collectBindingNames(pattern, names);
    for (const name of names) declare(name, kind);
  };
  const enter = (node: EsNode) => {
    scopes.push(new Map());
    for (const param of children(node, 'params')) declarePattern(param, 'other');
    const catchParam = child(node, 'param');
    if (catchParam) declarePattern(catchParam, 'other');
  };
  const exit = () => { if (scopes.length > 1) scopes.pop(); };
  const assign = (name: string, kind: BindingKind) => {
    for (let i = scopes.length - 1; i >= 0; i -= 1) {
      if (scopes[i]!.has(name)) {
        scopes[i]!.set(name, kind);
        return;
      }
    }
    current().set(name, kind);
  };
  const kindOf = (name: string): BindingKind | undefined => {
    for (let i = scopes.length - 1; i >= 0; i -= 1) {
      const found = scopes[i]!.get(name);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const isAlias: AliasPredicate = (name) => kindOf(name) === 'capabilities';
  const isBarrelNamespace: AliasPredicate = (name) => kindOf(name) === 'barrel';
  return { enter, exit, declare, declarePattern, assign, isAlias, isBarrelNamespace };
}

function outerExpression(node: EsNode): EsNode {
  let cur = node;
  while (cur.parent && WRAPPER_TYPES.has(cur.parent.type) && child(cur.parent, 'expression') === cur) {
    cur = cur.parent;
  }
  return cur;
}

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

function isInsideStaticConcat(node: EsNode): boolean {
  const parent = outerExpression(node).parent;
  return parent?.type === 'BinaryExpression'
    && parent.operator === '+'
    && staticString(parent) !== undefined;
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

const isCapsName = (name: string | undefined, isAlias: AliasPredicate): boolean =>
  name === 'capabilities' || (name !== undefined && isAlias(name));

function isCapabilitiesBranch(expr: EsNode, isAlias: AliasPredicate): boolean {
  if (expr.type === 'ConditionalExpression') {
    return isCapabilitiesObject(child(expr, 'consequent'), isAlias)
      || isCapabilitiesObject(child(expr, 'alternate'), isAlias);
  }
  if (expr.type !== 'LogicalExpression') return false;
  if (expr.operator === '&&') return isCapabilitiesObject(child(expr, 'right'), isAlias);
  if (expr.operator === '??' || expr.operator === '||') {
    return isCapabilitiesObject(child(expr, 'left'), isAlias)
      || isCapabilitiesObject(child(expr, 'right'), isAlias);
  }
  return false;
}

function isCapabilitiesObject(node: EsNode | undefined, isAlias: AliasPredicate): boolean {
  const expr = unwrap(node);
  if (!expr) return false;
  if (expr.type === 'Identifier') return isCapsName(nameOf(expr), isAlias);
  if (expr.type === 'JSXIdentifier') return isCapsName(jsxName(expr), isAlias);
  if (expr.type === 'MemberExpression') return memberKey(expr) === 'capabilities';
  if (expr.type === 'JSXMemberExpression') return jsxName(child(expr, 'property')) === 'capabilities';
  if (expr.type === 'TSQualifiedName') return nameOf(child(expr, 'right')) === 'capabilities';
  return isCapabilitiesBranch(expr, isAlias);
}

// Supervisor Cards own a `notify` policy (`packages/web/src/lib/supervisor-cards.ts`).
// Every other `.notify` property read or destructure in cockpit source is a Webhooks run flag or client call.
function isCardObject(node: EsNode | undefined): boolean {
  const expr = unwrap(node);
  if (!expr) return false;
  const name = memberKey(expr) ?? nameOf(expr);
  return name !== undefined && /(?:^card|Card)$/.test(name);
}

function isCardNotifyLiteral(node: EsNode | undefined): boolean {
  const value = staticString(node);
  return value !== undefined && CARD_NOTIFY_POLICIES.has(value);
}

function extractImportSource(node: EsNode): string | undefined {
  const direct = importSpecifier(node);
  if (direct !== undefined) return direct;
  if (node.type === 'ImportExpression') return staticString(child(node, 'source'));
  if (node.type !== 'TSImportType') return undefined;
  const src = child(node, 'source') ?? child(node, 'argument');
  return src?.type === 'TSLiteralType' ? stringOf(child(src, 'literal')) : stringOf(src);
}

function resolveRelativeImport(file: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  return posix.join(posix.dirname(file), specifier).replace(/\.[cm]?[jt]sx?$/, '');
}

function isBlockedImportSource(file: string, specifier: string): boolean {
  if (BLOCKED_PACKAGE_IMPORT.test(specifier)) return true;
  const resolved = resolveRelativeImport(file, specifier);
  return WEBHOOK_MODULE.test(resolved ?? specifier.replace(/\.[cm]?[jt]sx?$/, ''))
    || (resolved !== undefined && BLOCKED_RELATIVE_IMPORT.test(resolved));
}

function isFeatureBarrelSource(file: string, specifier: string | undefined): boolean {
  if (!specifier) return false;
  if (BLOCKED_BARREL_PACKAGES.has(specifier)) return true;
  const resolved = resolveRelativeImport(file, specifier);
  return resolved !== undefined && BLOCKED_BARREL_RELATIVE.test(resolved);
}

function isContractSubpathSource(file: string, specifier: string | undefined): boolean {
  if (!specifier) return false;
  if (CONTRACT_SUBPATH_PACKAGE.test(specifier)) return true;
  const resolved = resolveRelativeImport(file, specifier);
  return resolved !== undefined && CONTRACT_SUBPATH_RELATIVE.test(resolved);
}

function isBlockedWebhookSymbol(name: string): boolean {
  return /webhook/i.test(name);
}

function isBlockedBarrelSymbol(name: string): boolean {
  return BLOCKED_BARREL_EXACT.has(name)
    || /automation/i.test(name)
    || isBlockedWebhookSymbol(name)
    || /^(?:Reports|reports|REPORTS_)/.test(name);
}

function isBlockedImportName(name: string, fromBarrel: boolean, fromContractSubpath = false): boolean {
  return BLOCKED_IMPORT_NAMES.has(name)
    || (fromBarrel && isBlockedBarrelSymbol(name))
    || (fromContractSubpath && isBlockedWebhookSymbol(name));
}

function blockedQualifierName(node: EsNode | undefined, fromBarrel: boolean, fromContractSubpath = false): string | undefined {
  if (!node) return undefined;
  if (node.type === 'Identifier') {
    const name = nameOf(node);
    return name && isBlockedImportName(name, fromBarrel, fromContractSubpath) ? name : undefined;
  }
  if (node.type === 'TSQualifiedName') {
    return blockedQualifierName(child(node, 'right'), fromBarrel, fromContractSubpath)
      ?? blockedQualifierName(child(node, 'left'), fromBarrel, fromContractSubpath);
  }
  return undefined;
}

function specifierBlockedName(spec: EsNode, fromBarrel: boolean, fromContractSubpath = false): string | undefined {
  const primary = child(spec, spec.type === 'ImportSpecifier' ? 'imported' : 'local');
  const secondary = child(spec, spec.type === 'ImportSpecifier' ? 'local' : 'exported');
  const firstName = nameOf(primary) ?? stringOf(primary);
  if (firstName !== undefined && isBlockedImportName(firstName, fromBarrel, fromContractSubpath)) return firstName;
  const secondName = nameOf(secondary) ?? stringOf(secondary);
  return secondName !== undefined && BLOCKED_IMPORT_NAMES.has(secondName) ? secondName : undefined;
}

function checkImportSpecifiers(node: EsNode, report: Report, fromBarrel: boolean, fromContractSubpath = false): void {
  if (node.type === 'TSImportType') {
    const name = blockedQualifierName(child(node, 'qualifier'), fromBarrel, fromContractSubpath);
    if (name) report(node, `Cockpit source must not import \`${name}\`. ${REASON}`);
    return;
  }
  for (const spec of children(node, 'specifiers')) {
    const bad = specifierBlockedName(spec, fromBarrel, fromContractSubpath);
    if (bad) report(spec, `Cockpit source must not import \`${bad}\`. ${REASON}`);
  }
}

function checkObjectPatternKeys(
  pattern: EsNode | undefined,
  matches: (key: string) => boolean,
  describe: (key: string) => string,
  report: Report,
): void {
  if (pattern?.type !== 'ObjectPattern') return;
  for (const prop of children(pattern, 'properties')) {
    if (prop.type !== 'Property') continue;
    const key = propKey(prop);
    if (key && matches(key)) report(prop, `${describe(key)} ${REASON}`);
  }
}

const checkCapabilitiesPattern = (pattern: EsNode | undefined, report: Report): void =>
  checkObjectPatternKeys(pattern, key => BLOCKED_CAPABILITIES.has(key), key => `Cockpit source must not destructure \`capabilities.${key}\`.`, report);

const checkBarrelPattern = (pattern: EsNode | undefined, namespace: string, report: Report): void =>
  checkObjectPatternKeys(pattern, key => isBlockedImportName(key, true), key => `Cockpit source must not import \`${key}\` via barrel namespace \`${namespace}\`.`, report);

function isImportSourceLiteral(outer: EsNode): boolean {
  const parent = outer.parent;
  if (!parent) return false;
  if (parent.type === 'ImportDeclaration' || parent.type === 'ExportAllDeclaration'
    || parent.type === 'ExportNamedDeclaration' || parent.type === 'ImportExpression') {
    return child(parent, 'source') === outer;
  }
  if (parent.type === 'TSExternalModuleReference') return child(parent, 'expression') === outer;
  if (parent.type === 'TSImportType') return child(parent, 'source') === outer || child(parent, 'argument') === outer;
  if (parent.type === 'TSLiteralType' && parent.parent?.type === 'TSImportType') return true;
  if (parent.type === 'CallExpression' && nameOf(unwrap(child(parent, 'callee'))) === 'require') {
    return children(parent, 'arguments')[0] === outer;
  }
  return false;
}

function callNameOf(node: EsNode): string | undefined {
  const callee = unwrap(child(node, 'callee'));
  if (!callee) return undefined;
  return callee.type === 'Identifier' ? nameOf(callee) : memberKey(callee);
}

function isCapabilitiesIndexedAccess(node: EsNode): boolean {
  const obj = child(node, 'objectType');
  return obj?.type === 'TSIndexedAccessType' && tsIndexedString(child(obj, 'indexType')) === 'capabilities';
}

function isCapabilitiesObjectPattern(pattern: EsNode, isAlias: AliasPredicate): boolean {
  const parent = pattern.parent;
  if (!parent) return false;
  if (parent.type === 'VariableDeclarator' && child(parent, 'id') === pattern) {
    return isCapabilitiesObject(child(parent, 'init'), isAlias);
  }
  if (parent.type === 'AssignmentExpression' && child(parent, 'left') === pattern) {
    return isCapabilitiesObject(child(parent, 'right'), isAlias);
  }
  const prop = parent.type === 'AssignmentPattern' && child(parent, 'left') === pattern ? parent.parent : parent;
  return prop?.type === 'Property' && prop.parent?.type === 'ObjectPattern' && propKey(prop) === 'capabilities';
}

function isHandledCapabilitiesLiteral(outer: EsNode, isAlias: AliasPredicate): boolean {
  const parent = outer.parent;
  if (!parent) return false;
  if (parent.type === 'MemberExpression' && parent.computed && child(parent, 'property') === outer) {
    return isCapabilitiesObject(child(parent, 'object'), isAlias);
  }
  if (parent.type === 'CallExpression' && children(parent, 'arguments')[0] === outer) {
    const callName = callNameOf(parent);
    return callName !== undefined && CAPABILITY_HOOKS.has(callName);
  }
  if (parent.type === 'TSLiteralType' && parent.parent?.type === 'TSIndexedAccessType') {
    return isCapabilitiesIndexedAccess(parent.parent);
  }
  return parent.type === 'Property'
    && child(parent, 'key') === outer
    && parent.parent?.type === 'ObjectPattern'
    && isCapabilitiesObjectPattern(parent.parent, isAlias);
}

function isHandledStringPosition(node: EsNode, exact: string | undefined, isAlias: AliasPredicate): boolean {
  const outer = outerExpression(node);
  if (isImportSourceLiteral(outer)) return true;
  if (exact !== undefined && WEBHOOK_MEMBER_KEYS.has(exact)) {
    const parent = outer.parent;
    if (parent?.type === 'MemberExpression' && parent.computed && child(parent, 'property') === outer) return true;
    if (parent?.type === 'TSLiteralType' && parent.parent?.type === 'TSIndexedAccessType') return true;
  }
  if (exact !== undefined && BLOCKED_CAPABILITIES.has(exact)) {
    return isHandledCapabilitiesLiteral(outer, isAlias);
  }
  return false;
}

function checkFeatureText(node: EsNode, text: string, exact: string | undefined, report: Report): void {
  if (text.startsWith('webhook.')) {
    report(node, `Cockpit source must not hardcode a Webhooks event. ${REASON}`);
    return;
  }
  if (exact === 'automation-change') {
    report(node, `Cockpit source must not hardcode workspace event \`'automation-change'\`. ${REASON}`);
    return;
  }
  if (exact !== undefined && BLOCKED_FEATURE_IDS.has(exact)) {
    report(node, `Cockpit source must not hardcode plugin feature identifier \`'${exact}'\`. ${REASON}`);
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
  const callName = callNameOf(node);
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

function isDuplicateIdentifier(node: EsNode, name: string, file: string): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === 'Property' && parent.shorthand && child(parent, 'value') === node) return true;
  if (parent.type === 'ImportSpecifier' || parent.type === 'ExportSpecifier') {
    const decl = parent.parent;
    if (decl && isFeatureBarrelSource(file, extractImportSource(decl)) && isBlockedBarrelSymbol(name)) return true;
  }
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

function barrelNamespaceOf(node: EsNode | undefined, isBarrelNamespace: AliasPredicate): string | undefined {
  const expr = unwrap(node);
  const name = expr?.type === 'Identifier' ? nameOf(expr) : expr?.type === 'JSXIdentifier' ? jsxName(expr) : undefined;
  return name && isBarrelNamespace(name) ? name : undefined;
}

export function noPluginFeatureInCockpitVisitors(report: Report, file: string): Visitors {
  const bindings = createBindingTracker();

  const checkImport = (node: EsNode) => {
    const spec = extractImportSource(node);
    if (spec && isBlockedImportSource(file, spec)) {
      report(node, `Cockpit source must not import \`${spec}\`. ${REASON}`);
      return;
    }
    const fromBarrel = isFeatureBarrelSource(file, spec);
    const fromContractSubpath = !fromBarrel && isContractSubpathSource(file, spec);
    if ((fromBarrel || fromContractSubpath) && node.type === 'ImportDeclaration') {
      for (const s of children(node, 'specifiers')) {
        if (s.type !== 'ImportNamespaceSpecifier') continue;
        const local = nameOf(child(s, 'local'));
        if (local) bindings.declare(local, 'barrel');
      }
    }
    checkImportSpecifiers(node, report, fromBarrel, fromContractSubpath);
  };

  const checkMemberAccess = (node: EsNode, target: EsNode | undefined, key: string | undefined): boolean => {
    if (!key) return false;
    const barrel = barrelNamespaceOf(target, bindings.isBarrelNamespace);
    if (barrel && isBlockedImportName(key, true)) {
      report(node, `Cockpit source must not import \`${key}\` via barrel namespace \`${barrel}\`. ${REASON}`);
      return true;
    }
    if (BLOCKED_CAPABILITIES.has(key) && isCapabilitiesObject(target, bindings.isAlias)) {
      report(node, `Cockpit source must not read \`capabilities.${key}\`. ${REASON}`);
      return true;
    }
    if (WEBHOOK_MEMBER_KEYS.has(key)) {
      report(node, `Cockpit source must not access Webhooks endpoint or field \`${key}\`. ${REASON}`);
      return true;
    }
    if (key === 'notify' && !isCardObject(target)) {
      report(node, `Cockpit source must not read \`.notify\` outside SupervisorCard. ${REASON}`);
      return true;
    }
    return false;
  };

  return {
    ...Object.fromEntries(SCOPE_NODES.flatMap(type => [[type, bindings.enter], [`${type}:exit`, bindings.exit]])),
    ...Object.fromEntries(IMPORT_NODE_TYPES.map(type => [type, checkImport])),

    CallExpression: node => checkCallExpression(node, file, report),

    MemberExpression(node) {
      const key = memberKey(node);
      if (checkMemberAccess(node, child(node, 'object'), key)) return;
      if (key && node.computed && isBlockedIdentifier(key)) {
        report(node, `Cockpit source must not access plugin feature field \`${key}\`. ${REASON}`);
      }
    },

    JSXMemberExpression: node => {
      checkMemberAccess(node, child(node, 'object'), jsxName(child(node, 'property')));
    },

    TSQualifiedName: node => {
      checkMemberAccess(node, child(node, 'left'), nameOf(child(node, 'right')));
    },

    TSIndexedAccessType(node) {
      const key = tsIndexedString(child(node, 'indexType'));
      if (!key) return;
      if (isBlockedIdentifier(key) || WEBHOOK_MEMBER_KEYS.has(key)) {
        report(node, `Cockpit source must not access plugin feature field \`${key}\`. ${REASON}`);
        return;
      }
      if (BLOCKED_CAPABILITIES.has(key) && isCapabilitiesIndexedAccess(node)) {
        report(node, `Cockpit source must not read \`capabilities.${key}\`. ${REASON}`);
      }
    },

    ObjectPattern(node) {
      const parent = node.parent;
      const prop = parent?.type === 'AssignmentPattern' && child(parent, 'left') === node ? parent.parent : parent;
      if (prop?.type === 'Property') {
        const key = propKey(prop);
        if (key && /(?:^card|Card)$/.test(key)) return;
      }
      const source = parent?.type === 'VariableDeclarator' ? child(parent, 'init') : parent?.type === 'AssignmentExpression' ? child(parent, 'right') : undefined;
      if (!isCardObject(source)) checkObjectPatternKeys(node, key => key === 'notify', () => 'Cockpit source must not destructure `notify` outside SupervisorCard.', report);
    },

    JSXIdentifier(node) {
      const name = jsxName(node);
      if (name && isBlockedIdentifier(name)) report(node, `Cockpit source must not reference plugin component ${name}. ${REASON}`);
    },

    VariableDeclarator(node) {
      const id = child(node, 'id');
      const init = child(node, 'init');
      const isCaps = isCapabilitiesObject(init, bindings.isAlias);
      const barrel = barrelNamespaceOf(init, bindings.isBarrelNamespace);
      const idName = nameOf(id);
      if (idName) {
        bindings.declare(idName, isCaps ? 'capabilities' : barrel ? 'barrel' : 'other');
        return;
      }
      bindings.declarePattern(id, 'other');
      if (barrel) checkBarrelPattern(id, barrel, report);
      if (isCaps) checkCapabilitiesPattern(id, report);
    },

    AssignmentExpression(node) {
      const left = child(node, 'left');
      const right = child(node, 'right');
      const isCaps = isCapabilitiesObject(right, bindings.isAlias);
      const barrel = barrelNamespaceOf(right, bindings.isBarrelNamespace);
      const leftName = nameOf(left);
      if (leftName) {
        if (node.operator === '=') bindings.assign(leftName, isCaps ? 'capabilities' : barrel ? 'barrel' : 'other');
        return;
      }
      if (barrel) checkBarrelPattern(left, barrel, report);
      if (isCaps) checkCapabilitiesPattern(left, report);
    },

    Property(node) {
      const key = propKey(node);
      if (!key) return;
      if (node.parent?.type === 'ObjectPattern' && key === 'capabilities') {
        const val = child(node, 'value');
        const target = val?.type === 'AssignmentPattern' ? child(val, 'left') : val;
        const aliasName = nameOf(target);
        if (aliasName && aliasName !== 'capabilities') bindings.declare(aliasName, 'capabilities');
        else checkCapabilitiesPattern(target, report);
      }
      if (node.parent?.type === 'ObjectExpression' && key === 'notify' && !isCardNotifyLiteral(child(node, 'value'))) {
        report(node, `Cockpit source must not pass a Webhooks \`notify\` property. ${REASON}`);
      }
      if ((node.computed || child(node, 'key')?.type === 'Literal') && isBlockedIdentifier(key)) {
        report(node, `Cockpit source must not reference plugin feature field \`${key}\`. ${REASON}`);
      }
    },

    Identifier(node) {
      const name = nameOf(node);
      if (!name || !isBlockedIdentifier(name) || isDuplicateIdentifier(node, name, file)) return;
      report(node, `Cockpit source must not reference plugin feature identifier \`${name}\`. ${REASON}`);
    },

    Literal(node) {
      if (typeof node.value !== 'string' || isInsideStaticConcat(node)) return;
      if (isHandledStringPosition(node, node.value, bindings.isAlias)) return;
      checkFeatureText(node, node.value, node.value, report);
    },

    TemplateLiteral(node) {
      if (isInsideStaticConcat(node)) return;
      const quasis = children(node, 'quasis');
      const parts = quasis.map(q => {
        const value = q.value as { cooked?: unknown; raw?: unknown } | undefined;
        return typeof value?.cooked === 'string' ? value.cooked : (typeof value?.raw === 'string' ? value.raw : '');
      });
      const text = parts.join('\0');
      const exact = children(node, 'expressions').length === 0 ? parts[0] : undefined;
      if (isHandledStringPosition(node, exact, bindings.isAlias)) return;
      checkFeatureText(node, text, exact, report);
    },

    BinaryExpression(node) {
      if (node.operator !== '+' || isInsideStaticConcat(node)) return;
      const text = staticString(node);
      if (text === undefined || isHandledStringPosition(node, text, bindings.isAlias)) return;
      checkFeatureText(node, text, text, report);
    },
  };
}

export const noPluginFeatureInCockpit: AstRule = {
  name: 'no-plugin-feature-in-cockpit',
  description: 'Cockpit source in packages/web/src must not hardcode Reports, Automations or Webhooks names (ADRs 0084 and 0085, hearsay-tools/squawk#5512).',
  applies,
  create: (report, { file }) => noPluginFeatureInCockpitVisitors(report, file),
};
