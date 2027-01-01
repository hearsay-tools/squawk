import { posix } from 'node:path';
import { compare, matches, name, property, resolveAlias, returned } from './source.mjs';

// Closed list of first-party registrations, including handler routes outside the
// typed project manifest. Resolve imports and factories before applying the policy.
const permitted = [
  'features/activity/index.ts activity workspace createActivityRoutes',
  'features/automations/index.ts automations project automationsRoutes',
  'features/automations/index.ts automation-checks workspace automationChecksRoutes',
  'features/hosts/index.ts hosts workspace createHostsRoutes',
  'features/hosts/index.ts hosts-gateway ALL /api/v1/hosts/:hostId/api/v1/* handleHostGatewayRequest',
  'features/mcp/index.ts mcp ALL /api/v1/mcp handleMcpHttpRequest',
  'features/conversations/settings.ts conversations-settings-read GET /api/v1/p/:projectId/conversations/settings handleRead',
  'features/conversations/settings.ts conversations-settings-write PATCH /api/v1/p/:projectId/conversations/settings/save handleWrite',
  'plugins/reports/src/index.ts reports project createReportsRoutes',
];

function definition(files, source, argument) {
  const link = source.imports.get(argument.name);
  if (link) {
    source = files.get(posix.join(posix.dirname(source.file), link.from));
    argument = source?.bindings.get(link.imported);
  } else if (argument.name) argument = source.bindings.get(argument.name);
  if (argument?.type === 'CallExpression' && !argument.arguments.length) {
    argument = returned(source.functions.get(name(argument.callee)));
  }
  if (argument?.type !== 'ObjectExpression' || argument.properties.some(p => p.type === 'SpreadElement' || p.computed)) {
    throw new Error('unresolved plugin HTTP registration');
  }
  return { source, argument };
}

export function describe(files, caller, node) {
  const { source, argument } = definition(files, caller, node.arguments[0]);
  const field = key => property(argument, key);
  const value = key => field(key)?.value ?? source.bindings.get(field(key)?.name)?.value;
  const bundle = value('kind') === 'bundle';
  const handler = field(bundle ? 'createRoutes' : 'handle');
  const result = returned(handler);
  const id = value('id');
  const target = name(result?.callee ?? result ?? handler);
  if (id === 'hosts' && !matches(property(result?.arguments?.[0], 'capabilities'), 'context.server.capabilities')) {
    throw new Error('hosts permission source changed');
  }
  if (id === 'hosts-gateway' && !matches(handler, `(request, context) => {
    const supervisor = options.supervisor ?? (context.server ? getHostSupervisorManager(context.server) : undefined);
    return handleHostGatewayRequest(request, { home: context.home, supervisor }, options);
  }`)) throw new Error('gateway handler changed');
  const route = bundle ? value('scope') : `${value('method')} ${value('path')}`;
  return `${caller.file} ${id} ${route} ${target}`;
}

// Both sides must be direct statements of the same decision. A matching
// predicate above an unrelated or inverted receiver is not a mount policy.
function dispatchPair([yes, no], owner, condition, positive, negative) {
  const decision = yes?.parents.findLast(p => p.type === 'IfStatement');
  const direct = (branch, edge) => {
    const statements = branch.type === 'BlockStatement' ? branch.body : [branch];
    return statements.some(statement => statement.expression === edge.node);
  };
  return yes?.owner === owner && no?.owner === owner && matches(decision?.test, condition) &&
    decision.alternate && direct(decision.consequent, yes) && direct(decision.alternate, no) &&
    matches(yes.node, positive) && matches(no.node, negative);
}

export function checkMounts(server, adapter) {
  const mounts = server.calls.filter(({ node }) => ['mountPluginRouteBundles', 'mountPluginHttpRoutes'].includes(name(node.callee)));
  const [bundles, handlers] = mounts.map(({ node }) => node.arguments[0]);
  const project = server.calls.find(({ node }) => matches(node, 'app.route(V1_SCOPED_PREFIX, v1)'));
  if (mounts.length !== 2 || !project || mounts[0].node.end > project.node.start || mounts[1].node.start < project.node.end ||
    !matches(property(handlers, 'routed'), 'routed') || !matches(property(bundles, 'v1'), 'v1') ||
    !matches(property(bundles, 'workspaceV1'), 'workspaceV1')) throw new Error('missing plugin mounts');
  for (const mount of [bundles, handlers]) {
    if (!matches(property(mount, 'httpRoutes'), 'deps.httpRoutes') || !matches(property(mount, 'settingsAdmin'), '() => capabilities().settingsAdmin')) {
      throw new Error('plugin mount policy changed');
    }
  }
  const edges = adapter.calls.filter(({ node }) => ['all', 'on', 'route'].includes(name(node.callee)));
  if (edges.length !== 4 ||
    !dispatchPair(edges, 'mountPluginRouteBundles', `route.scope === 'project'`,
      `input.v1.route('/', subApp)`, `input.workspaceV1.route('/', subApp)`) ||
    !dispatchPair(edges.slice(2), 'mountPluginHttpRoutes', `route.method === 'ALL'`,
      'input.routed.all(route.path, handler)', 'input.routed.on(route.method, route.path, handler)')) {
    throw new Error('plugin dispatch changed');
  }
  if (!matches(adapter.bindings.get('policy'), 'cockpit.settingsRouteAccess(route, input.routed.routes, input.settingsMiddleware)') ||
    !matches(adapter.bindings.get('handler'), `(c) => {
    if (policy?.admin && !routeContext.settingsAdmin()) return c.json({ error: 'Run hsq remote-settings enable on the host.' }, 409);
    return route.handle(c.req.raw, routeContext);
  }`)) throw new Error('plugin permission dispatch changed');
}

export function registersRoute(source, node) {
  const target = resolveAlias(source, node.callee);
  const id = name(target);
  return id === 'registerHttpRoute' || source.imports.get(id)?.imported === 'registerHttpRoute';
}

export function plugins(files) {
  const observed = [];
  for (const source of files.values()) {
    for (const {node} of source.calls) {
      if (registersRoute(source, node)) observed.push(describe(files, source, node));
    }
  }
  const errors = compare(observed, permitted, 'HTTP registration');
  if (errors.length) throw new Error(errors.join('\n'));
  checkMounts(files.get('server/server.ts'), files.get('server/plugin-http-routes.ts'));
  return observed;
}
