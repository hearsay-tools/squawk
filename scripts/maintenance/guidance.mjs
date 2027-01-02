import { matches, parseSource, same } from './source.mjs';

const server = 'server/server.ts';
const route = 'server/update-guidance-routes.ts';
const review = 'update-check/review.ts';

// A second handler must not reach the resolver by aliasing the import or
// handing the factory to another router. AppType imports only its type.
const roles = new Map([
  ['createUpdateGuidanceRoutes', [server, route]], ['createUpdateReview', [route, review]],
  ['resolveUpdate', ['update-check.ts', review]],
]);
export function guidanceReferences(source) {
  const errors = [];
  for (const [id, files] of roles) {
    if (files.includes(source.file) || (source.file === 'server/app-type.ts' && id === 'createUpdateGuidanceRoutes')) continue;
    if (source.references.has(id) || [...source.imports.values()].some(spec => spec.imported === id && !spec.typeOnly)) {
      errors.push(`${source.file}: unreviewed guidance entry ${id}`);
    }
  }
  if (source.file === 'update-check.ts' && !stableDiscovery(source)) errors.push('guidance: startup must only resolve Stable');
  return errors;
}

function stableDiscovery(source) {
  const entry = source.functions.get('resolveUpdate');
  const call = source.calls.find(({ node }) => node.callee.name === 'resolveUpdate');
  if ([...source.imports.values()].some(spec => spec.imported === 'resolveUpdate')) return false;
  return source.references.get('resolveUpdate')?.length === 2 && entry?.id && call?.owner === 'checkForUpdate' &&
    matches(call.node, "resolveUpdate('stable')");
}

function imports(source, expected) {
  return Object.entries(expected).every(([name, from]) => {
    const spec = source?.imports.get(name);
    return spec?.from === from && spec.imported === name && spec.kind === 'ImportSpecifier' && !spec.typeOnly;
  });
}
function mounted(source) {
  const binding = source?.bindings.get('guidanceRoutes');
  return imports(source, { createUpdateGuidanceRoutes: './update-guidance-routes.ts', resolveCapabilities: './capabilities.ts' }) &&
    source.references.get('createUpdateGuidanceRoutes')?.length === 3 && source.references.get('guidanceRoutes')?.length === 2 &&
    matches(source.bindings.get('capabilities'), '() => resolveCapabilities(process.env, bindHost, deps.squawkPort?.(), deps.home, deps.capabilities)') &&
    matches(source.bindings.get('serverGeneration'), "Buffer.from(randomUUID(), 'utf8').toString('utf8')") &&
    matches(binding, `createUpdateGuidanceRoutes({
      source: deps.guidance, generation: serverGeneration, capabilities, port: deps.squawkPort, bindHost, home: deps.home,
    })`);
}

// Check the actual route and the decisions on both sides of each async
// boundary. Parse comparisons ignore spelling of quotes, whitespace and types.
const guards = parseSource('policy.ts', `
function authority(ctx) {
  const port = ctx.port?.();
  if (!port || !isLoopbackHost(ctx.bindHost)) return null;
  const caps = ctx.capabilities();
  if (!caps.settingsAdmin) return null;
  const grant = caps.localHandoff ? 'local' : readRemoteSettings(process.env, ctx.home).grants.find(g => g.port === port)?.enabledAt;
  return grant ? \`\${ctx.generation}:\${port}:\${grant}\` : null;
}
function createUpdateGuidanceRoutes(ctx) {
  const review = ctx.source && createUpdateReview({ ...ctx.source, access: () => authority(ctx) });
  return new Hono().post('/update-guidance',
    async (c, next) => {
      c.header('Cache-Control', 'no-store');
      if (c.req.header('x-hsq-direct') !== '1') return c.json({ error: 'Direct requests only.' }, 409);
      await next();
    },
    jsonZodValidator(updateGuidanceRequestSchema, { message: 'Invalid review request.' }),
    async c => {
      const answer = await review?.(c.req.valid('json'), c.req.raw.signal);
      if (!answer) return c.json({ error: refusal(ctx) }, 409);
      return c.json(answer, 200);
    });
}
function selection(action, previous?: Review) {
  if (action.action === 'review') return { channel: action.channel ?? 'stable', explicit: action.channel !== undefined };
  if (action.action === 'confirm' && previous?.result.state === 'lower') return previous;
  if (action.action === 'copy' && previous?.result.state === 'ready') return previous;
  return null;
}
function sameRelease(build, previous?: Review) {
  const prior = previous?.build;
  return prior && prior.version === build.version && prior.commit === build.commit && prior.integrity === build.integrity && prior.invocation === build.invocation;
}
function current(flow, signal?: AbortSignal) {
  const target = deps.target();
  return !signal?.aborted && now() < flow.expires && deps.access() === flow.access && target.version === flow.target.version
    && target.listener === flow.target.listener && target.machine === flow.target.machine;
}
async function inspect(signal?: AbortSignal) {
  const access = deps.access();
  if (!access) return null;
  const target = { ...deps.target() };
  const expires = now() + lifetime;
  const installation = await deps.launch.inspect(target.version);
  const flow = { expires, access, target, installation };
  if (!current(flow, signal)) return null;
  return { state: 'inspected', ...remember(flow) };
}
async function unchanged(flow, signal?: AbortSignal) {
  const installation = await deps.launch.inspect(flow.target.version);
  return current(flow, signal) && installation?.identity === flow.installation?.identity;
}
async function advance(flow, request, signal?: AbortSignal) {
  const choice = selection(request, flow.reviewed);
  if (!choice || (choice.channel === 'dev' && !deps.dev)) return null;
  if (!current(flow, signal) || !await unchanged(flow, signal)) return null;
  const build = await resolve(choice.channel);
  if (!await unchanged(flow, signal)) return null;
}
async function recheck() {
  if (request.action !== 'review' && !sameRelease(build, flow.reviewed)) return null;
}
function createUpdateReview(deps) {
  let pending = 0;
  const flows = new Map();
  const now = deps.clock ?? (() => performance.now());
  const resolve = deps.resolve ?? resolveUpdate;
  function remember(flow) {
    const id = randomUUID();
    if (flows.size >= 128) flows.delete(flows.keys().next().value!);
    flows.set(id, flow);
    return { id, remainingMs: flow.expires - now(), dev: deps.dev };
  }
  return async (request, signal?: AbortSignal) => {
    for (const [id, flow] of flows) if (now() >= flow.expires) flows.delete(id);
    if (pending >= 128) return null;
    pending++;
    try {
      if (request.action === 'inspect') return await inspect(signal);
      const flow = flows.get(request.id);
      if (!flow) return null;
      flows.delete(request.id);
      return await advance(flow, request, signal);
    } catch { return null; }
    finally { pending--; }
  };
}
`).functions;

function guarded(source, names) {
  return names.every(id => same(source?.functions.get(id), guards.get(id)));
}
function lookup(source) {
  const fn = source.functions.get('advance');
  const advance = fn?.body.body;
  const unavailable = advance?.[5];
  return same({ ...fn, body: { ...fn?.body, body: advance?.slice(0, 5) } }, guards.get('advance')) &&
    unavailable?.type === 'IfStatement' && matches(unavailable.test, '!build') && !unavailable.alternate &&
    unavailable.consequent.type === 'ReturnStatement' && same(advance.slice(6, 7), guards.get('recheck').body.body);
}
// Only the checked factory initializer may use the imported resolver at runtime.
// A reference count alone would allow replacing a type query with a second lookup.
function resolverReferences(source, initializer) {
  const refs = source.references.get('resolveUpdate') ?? [];
  if (refs.length !== 4 || !refs.includes(initializer?.right)) return false;
  if ([...source.imports.values()].filter(spec => spec.imported === 'resolveUpdate').length !== 1) return false;
  const query = refs.map(ref => source.parentOf.get(ref)).find(node => node?.type === 'TSTypeQuery');
  const field = source.parentOf.get(source.parentOf.get(query));
  return field?.type === 'TSPropertySignature' && field.key.name === 'resolve' &&
    refs.filter(ref => source.parentOf.get(ref)?.type === 'ImportSpecifier').length === 2 &&
    source.references.get('resolve')?.length === 4;
}
function sequence(source) {
  const factory = source?.functions.get('createUpdateReview');
  if (!factory || !imports(source, { resolveUpdate: '../update-check.ts', randomUUID: 'node:crypto' })) return false;
  // Match the exact declarations in this factory, not unrelated functions with
  // the same name elsewhere. Only the already checked guards are elided.
  const local = ['current', 'inspect', 'unchanged', 'advance'];
  const body = factory.body.body;
  if (!local.every((id, i) => body[i + 5] === source.functions.get(id))) return false;
  const outer = { ...factory, body: { ...factory.body, body: [...body.slice(0, 5), ...body.slice(9)] } };
  return same(outer, guards.get('createUpdateReview')) && guarded(source, ['selection', 'sameRelease', 'current', 'inspect', 'unchanged']) &&
    resolverReferences(source, body[3].declarations[0].init) && lookup(source);
}
export function guidancePolicy(files) {
  const errors = [];
  if (!mounted(files.get(server))) errors.push('guidance: workspace binding changed');
  const handler = files.get(route);
  if (!guarded(handler, ['authority', 'createUpdateGuidanceRoutes']) || !imports(handler, {
    createUpdateReview: '../update-check/review.ts', readRemoteSettings: '../remote-settings.ts', isLoopbackHost: './capabilities.ts',
    jsonZodValidator: './validators.ts', updateGuidanceRequestSchema: '@open-mercato/cezar-contract/update-guidance',
  })) {
    errors.push('guidance: direct administrative entry changed');
  }
  if (!sequence(files.get(review))) errors.push('guidance: review, channel guard or release order changed');
  return errors;
}
