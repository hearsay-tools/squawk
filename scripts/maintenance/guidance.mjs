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
    if (files.includes(source.file) || source.file === 'server/app-type.ts') continue;
    if (source.references.has(id) || [...source.imports.values()].some(spec => spec.imported === id && !spec.typeOnly)) {
      errors.push(`${source.file}: unreviewed guidance entry ${id}`);
    }
  }
  return errors;
}

function mounted(source) {
  const binding = source?.bindings.get('guidanceRoutes');
  return source?.imports.get('createUpdateGuidanceRoutes')?.from === './update-guidance-routes.ts' &&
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
function selection(action, previous) {
  if (action.action === 'review') return { channel: action.channel ?? 'stable', explicit: action.channel !== undefined };
  if (action.action === 'confirm' && previous?.result.state === 'lower') return previous;
  if (action.action === 'copy' && previous?.result.state === 'ready') return previous;
  return null;
}
function sameRelease(build, previous) {
  const prior = previous?.build;
  return prior && prior.version === build.version && prior.commit === build.commit && prior.integrity === build.integrity && prior.invocation === build.invocation;
}
function current(flow, signal) {
  const target = deps.target();
  return !signal?.aborted && now() < flow.expires && deps.access() === flow.access && target.version === flow.target.version
    && target.listener === flow.target.listener && target.machine === flow.target.machine;
}
async function inspect(signal) {
  const access = deps.access();
  if (!access) return null;
  const target = { ...deps.target() };
  const expires = now() + lifetime;
  const installation = await deps.launch.inspect(target.version);
  const flow = { expires, access, target, installation };
  if (!current(flow, signal)) return null;
  return { state: 'inspected', ...remember(flow) };
}
async function unchanged(flow, signal) {
  const installation = await deps.launch.inspect(flow.target.version);
  return current(flow, signal) && installation?.identity === flow.installation?.identity;
}
async function advance(flow, request, signal) {
  const choice = selection(request, flow.reviewed);
  if (!choice || (choice.channel === 'dev' && !deps.dev)) return null;
  if (!current(flow, signal) || !await unchanged(flow, signal)) return null;
  const build = await resolve(choice.channel);
  if (!await unchanged(flow, signal)) return null;
}
async function recheck() {
  if (request.action !== 'review' && !sameRelease(build, flow.reviewed)) return null;
}
async function dispatch() {
  if (request.action === 'inspect') return await inspect(signal);
  const flow = flows.get(request.id);
  if (!flow) return null;
  flows.delete(request.id);
  return await advance(flow, request, signal);
}
`).functions;

function guarded(source, names) {
  return names.every(id => same(source?.functions.get(id)?.body, guards.get(id).body));
}
function lookup(source) {
  const advance = source.functions.get('advance')?.body.body;
  const unavailable = advance?.[5];
  return same(advance?.slice(0, 5), guards.get('advance').body.body) &&
    unavailable?.type === 'IfStatement' && matches(unavailable.test, '!build') && !unavailable.alternate &&
    unavailable.consequent.type === 'ReturnStatement' && same(advance.slice(6, 7), guards.get('recheck').body.body);
}
function sequence(source) {
  const factory = source?.functions.get('createUpdateReview')?.body.body;
  const dispatch = factory?.at(-1)?.argument?.body?.body?.find(s => s.type === 'TryStatement');
  return guarded(source, ['selection', 'sameRelease', 'current', 'inspect', 'unchanged']) &&
    source.imports.get('resolveUpdate')?.from === '../update-check.ts' && matches(source.bindings.get('resolve'), 'deps.resolve ?? resolveUpdate') &&
    source.references.get('resolve')?.length === 4 && same(dispatch?.block, guards.get('dispatch').body) && lookup(source);
}
export function guidancePolicy(files) {
  const errors = [];
  if (!mounted(files.get(server))) errors.push('guidance: workspace binding changed');
  const handler = files.get(route);
  if (!guarded(handler, ['authority', 'createUpdateGuidanceRoutes']) || handler.imports.get('createUpdateReview')?.from !== '../update-check/review.ts') {
    errors.push('guidance: direct administrative entry changed');
  }
  if (!sequence(files.get(review))) errors.push('guidance: review, channel guard or release order changed');
  return errors;
}
