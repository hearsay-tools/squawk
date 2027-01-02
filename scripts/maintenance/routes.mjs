import { connectedReads, gatewayPolicy, readAdapters } from './gateway.mjs';
import { directPackages } from './packages.mjs';
import { surface } from './policy.mjs';
import { plugins, registersRoute } from './plugins.mjs';
import { compare, matches, name, parseSource, property, resolveAlias, same } from './source.mjs';

const methods = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'on', 'use', 'route', 'mount', 'head', 'options', 'basePath']);
function rootOf(node) {
  while (node?.callee?.object && methods.has(name(node.callee))) node = node.callee.object;
  return node;
}
function isRoute(source, node) {
  if (!node.callee.object) return false;
  const method = name(node.callee);
  if (method && !methods.has(method)) return false;
  const root = rootOf(node);
  const base = name(root?.callee) ?? name(root);
  if (['Hono', 'createWorkspaceRoutes', 'createProjectRoutes', 'app', 'routed', 'v1', 'workspaceV1'].includes(base)) return true;
  const binding = rootOf(resolveAlias(source, root));
  if (['app', 'routed', 'v1', 'workspaceV1'].includes(name(binding)) || name(binding?.callee) === 'Hono') return true;
  const path = resolveAlias(source, node.arguments[0])?.value;
  return typeof path === 'string' && path.startsWith('/') && node.arguments.length > 1;
}

function literal(source, node, seen = new Set()) {
  if (seen.has(node)) throw new Error(`${source.file}: cyclic route path`);
  if (node?.type === 'StringLiteral') return node.value;
  if (node?.type === 'Identifier') return literal(source, source.bindings.get(node.name), new Set(seen).add(node));
  if (node?.type === 'TemplateLiteral') return node.quasis.map((part, i) => part.value.cooked +
    (node.expressions[i] ? literal(source, node.expressions[i], seen) : '')).join('');
  throw new Error(`${source.file}: unresolved route path or method`);
}

export function registrations(source) {
  const entries = [];
  for (const { node, owner, parents } of source.calls) {
    const bound = [];
    const callee = resolveAlias(source, node.callee, bound);
    const args = [...bound, ...node.arguments];
    if (!isRoute(source, { ...node, callee, arguments: args })) continue;
    const [path, ...handlers] = args;
    const method = name(callee)?.toUpperCase();
    if (!method) throw new Error(`${source.file}: unresolved route method`);
    const root = rootOf(node);
    const binding = parents.findLast(p => p.type === 'VariableDeclarator')?.id.name;
    const group = name(root) ?? binding ?? owner;
    const key = routeKey(source, method, path, handlers, parents);
    if (method === 'ROUTE') {
      const target = handlers[0];
      const factory = source.bindings.get(target.name)?.callee ?? target.callee;
      const mounted = factory?.type === 'Identifier' ? factory.name : name(target);
      if (!mounted) throw new Error(`${source.file}: unresolved mount`);
      entries.push({ key: `${key} ${mounted}`, group, owner, node, handlers });
      continue;
    }
    entries.push({ key, group, owner, node, handlers });
  }
  return entries.sort((a, b) => a.node.end - b.node.end);
}

export function checkRoutes(entries, policy) {
  const errors = [];
  for (const { key, handlers } of entries) {
    if (!Object.hasOwn(policy, key)) errors.push(`unreviewed route ${key}`);
    else for (const [index, guard] of policy[key].entries()) {
      if (handlers.length <= index + 1 || handlers[index].type !== 'Identifier' || handlers[index].name !== guard) errors.push(`${key}: missing ${guard}`);
    }
  }
  return errors;
}

function routeKey(source, method, path, handlers, parents) {
  // These two dynamic transports mount the separately enumerated definitions below.
  if (source.file === 'core/session-transport.ts' && path.name === 'prefix') return `${method} :prefix`;
  if (source.file === 'server/plugin-http-routes.ts' && ['ALL', 'ON'].includes(method)) {
    return `${method} ${[path, ...handlers].map(source.code).join(' ')}`;
  }
  if (source.file === 'server/plugin-marketplace-routes.ts' && path.name === 'path') {
    const loop = parents.findLast(p => p.type === 'ForOfStatement');
    return `${method} ${loop?.right.name ?? 'listing'}`;
  }
  return `${method} ${literal(source, path)}`;
}

export { gatewayPolicy };

const retry = 'POST /hosts/:id/retry';
const hostRules = {
  'ROUTE / createPackageRoutes': [],
  'POST /hosts': ['requireSettingsAdmin'], 'PATCH /hosts/:id': ['requireSettingsAdmin'],
  'DELETE /hosts/:id': ['requireSettingsAdmin'], [retry]: ['requireSettingsAdmin'],
};

export function hostPolicy(source, entries) {
  const errors = checkRoutes(entries.filter(e => !e.key.startsWith('GET ')), hostRules);
  if (!matches(source.bindings.get('hasSettingsAdmin'), '() => Boolean(capabilities().settingsAdmin)') ||
    !matches(source.bindings.get('requireSettingsAdmin'), `async (c, next) => {
      if (!hasSettingsAdmin()) return c.json(remoteHostsAdminRefusal(), 409);
      return next();
    }`)) errors.push('hosts: invalid requireSettingsAdmin');
  const mount = entries.find(e => e.key === 'ROUTE / createPackageRoutes');
  if (source.imports.get('createPackageRoutes')?.from !== './package-routes.ts' || mount?.handlers.length !== 1 ||
    !matches(mount.handlers[0], 'createPackageRoutes(deps, productIdentity().command)')) errors.push('hosts: invalid package mount');
  const again = entries.find(e => e.key === retry);
  const statements = again?.handlers.at(-1)?.body?.body?.[1]?.block?.body;
  const recheck = parseSource('policy.ts', `async function check() {
    const runtime = await supervisorManager.ensureConnected(id, host);
    if (!hasSettingsAdmin()) return c.json(remoteHostsAdminRefusal(), 409);
    const current = getHostById(home, id).host;
    if (!current || hostEntryFingerprint(current) !== hostEntryFingerprint(host)) {
      return c.json({ error: 'The saved connection changed.' }, 409);
    }
    return c.json({ host: toHostSummary(current, true, runtime) }, 200);
  }`).functions.get('check');
  if (!same(statements?.slice(5), recheck.body.body)) errors.push('hosts retry must recheck grant and identity');
  return errors;
}

export function packagePolicy(server, source) {
  const factory = server.calls.filter(({node}) => name(node.callee) === 'createPluginMarketplaceRoutes');
  const guard = source.calls.find(({parents}) => parents.some(p => p.type === 'ForOfStatement' && p.right.name === 'OPERATION_PATHS'));
  const errors = [];
  const body = source.functions.get('createPluginMarketplaceRoutes').body;
  if (factory.length !== 1 || !matches(property(factory[0].node.arguments[0], 'settingsAdmin'), '() => capabilities().settingsAdmin') ||
      !matches(source.bindings.get('OPERATION_PATHS'), `['/plugins/operations', '/plugins/operations/current']`) ||
      guard?.parents.at(-2)?.type !== 'ForOfStatement' || guard.parents.at(-3) !== body ||
      !matches(guard?.node, `app.use(path, async (c, next) => settingsAdmin() ? next() : c.json({ error: DISABLED }, 409))`)) {
    errors.push('plugins: missing settingsAdmin on operations');
  }
  if (!matches(factory[0]?.node, `createPluginMarketplaceRoutes({
    discovery: pluginDiscovery, management: pluginManagement,
    identity: () => ({ generation: serverGeneration, version, port: deps.squawkPort?.(), installId: readInstallMarker(deps.home.root)?.installId }),
    settingsAdmin: () => capabilities().settingsAdmin, localHandoff: () => capabilities().localHandoff,
  })`)) errors.push('plugins: invalid package identity or grant');
  return errors;
}

// Only the checked review sequence may select a channel. Keep the default
// denial for every handler, including handlers behind existing paths.
import { guidancePolicy, guidanceReferences } from './guidance.mjs';

export function routePolicy(source, entries) {
  const { file } = source;
  const groups = Object.groupBy(entries, e => e.group);
  const expected = surface[file] ?? {};
  const errors = compare(Object.keys(groups), Object.keys(expected), `${file} router`);
  if (entries.length) {
    for (const ref of source.references.keys()) {
      if (/^(?:\w*Channel|channel|HSQ_ENABLE_DEV_CHANNEL|(?:select|apply|change|set)Version|(?:update|restart)Server)$/.test(ref)) {
        errors.push(`${file}: unreviewed channel or maintenance operation: ${ref}`);
      }
    }
  }
  for (const [group, rows] of Object.entries(groups)) {
    const actual = rows.map(row => row.key);
    const allowed = expected[group] ?? [];
    if (!same(actual, allowed)) {
      const i = actual.findIndex((key, index) => key !== allowed[index]);
      errors.push(`${file} ${group}: unreviewed route or mount order at ${actual[i] ?? allowed[actual.length]}`);
    }
  }
  return errors;
}

export function routes(sources) {
  const files = new Map();
  const errors = [];
  let count = 0;
  for (const source of sources) {
    const entries = registrations(source);
    errors.push(...routePolicy(source, entries), ...connectedReads(source), ...guidanceReferences(source));
    if (source.file === 'features/hosts/routes.ts') errors.push(...hostPolicy(source, entries));
    if (source.file === 'features/hosts/gateway.ts') errors.push(...gatewayPolicy(source));
    if (entries.length || source.file === 'update-check/review.ts' || source.file.startsWith('features/') || source.file.startsWith('plugins/') ||
      source.calls.some(({node}) => registersRoute(source, node))) files.set(source.file, source);
    count += entries.length;
  }
  errors.push(...guidancePolicy(files));
  for (const file of [...Object.keys(surface), ...readAdapters, 'features/hosts/gateway.ts']) if (!files.has(file)) errors.push(`missing ${file}`);
  if (errors.length) throw new Error(errors.join('\n'));
  directPackages(files);
  errors.push(...packagePolicy(files.get('server/server.ts'), files.get('server/plugin-marketplace-routes.ts')));
  if (errors.length) throw new Error(errors.join('\n'));
  return { summary: `${count} router entries, ${plugins(files).length} plugin registrations, gateway checked`, missing: [] };
}
