import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { guidancePolicy, guidanceReferences } from './maintenance/guidance.mjs';
import { gatewayPolicy, registrations, routePolicy } from './maintenance/routes.mjs';
import { parseSource } from './maintenance/source.mjs';

const server = 'server/server.ts';
const route = 'server/update-guidance-routes.ts';
const review = 'update-check/review.ts';
const gateway = 'features/hosts/gateway.ts';
const read = file => readFileSync(new URL(`../packages/cezar/src/${file}`, import.meta.url), 'utf8');
const sources = new Map([server, route, review, gateway].map(file => [file, parseSource(file, read(file))]));
function inspect(file, before, after) {
  const files = new Map(sources);
  const original = read(file);
  assert.ok(original.includes(before), before);
  const source = parseSource(file, original.replace(before, after));
  files.set(file, source);
  return [...routePolicy(source, registrations(source)), ...guidanceReferences(source), ...guidancePolicy(files), ...(file === gateway ? gatewayPolicy(source) : [])];
}

test('guidance requires one workspace mount, direct validated POST and actual-port administrative grant', () => {
  assert.deepEqual(guidancePolicy(sources), []);
  for (const [file, before, after] of [
    [server, 'isLoopbackHostHeader, resolveCapabilities', 'isLoopbackHostHeader, mock as resolveCapabilities'],
    [route, 'import { readRemoteSettings }', 'import { other as readRemoteSettings }'],
    [route, 'function authority(ctx', 'async function authority(ctx'], [route, 'function authority(ctx', 'function authority(fake'],
    [server, ".route('/', guidanceRoutes)", ''], [server, 'port: deps.squawkPort', 'port: () => 4321'],
    [server, 'generation: serverGeneration', "generation: 'same'"], [server, '() => resolveCapabilities(', '() => true || resolveCapabilities('],
    [route, "post('/update-guidance'", "post('/updates'"], [route, 'new Hono()', "new Hono().get('/extra', leak)"],
    [route, "c.req.header('x-hsq-direct') !== '1'", 'false'], [route, 'jsonZodValidator(updateGuidanceRequestSchema', 'jsonZodValidator(other'],
    [route, '!caps.settingsAdmin', 'false'], [route, 'g.port === port', 'true'], [route, '!isLoopbackHost(ctx.bindHost)', 'false'],
    [route, '() => authority(ctx)', "() => 'approved'"], [route, 'const answer =', 'return c.json({}); const answer ='],
  ]) assert.ok(inspect(file, before, after).length, before);
});

test('guidance rejects lookup before gating, replays, changed bindings and missing release checks', () => {
  for (const [before, after] of [
    ['function sameRelease', 'async function sameRelease'], ['function selection', 'function* selection'],
    ['for (const [id, flow]', 'return leak(); for (const [id, flow]'], ['let pending = 0;', 'return bypass; let pending = 0;'],
    ['installedChannel, resolveUpdate', 'installedChannel, forged as resolveUpdate'],
    ['!deps.dev', 'false'], ["action.channel ?? 'stable'", "action.channel ?? 'dev'"],
    ['const choice =', "await resolve('dev'); const choice ="], ['flows.delete(request.id);', ''],
    ['now() < flow.expires', 'true'], ['deps.access() === flow.access', 'true'],
    ['target.listener === flow.target.listener', 'true'], ['installation?.identity === flow.installation?.identity', 'true'],
    ['if (!await unchanged(flow, signal)) return null;', ''], ['!sameRelease(build, flow.reviewed)', 'false'],
    ['prior.integrity === build.integrity', 'true'], ['const resolve = deps.resolve ?? resolveUpdate', 'const resolve = forged'],
    ['const build = await resolve(choice.channel);', "const build = await resolve('dev');"],
  ]) assert.ok(inspect(review, before, after).length, before);
  assert.ok(inspect(route, 'const review =', 'const bypass = createUpdateReview(other); const review =').length);
});

test('guidance limits the resolver to Stable discovery and the guarded review lookup', () => {
  const discovery = 'update-check.ts';
  assert.deepEqual(guidanceReferences(parseSource(discovery, read(discovery))), []);
  assert.ok(inspect(discovery, "resolveUpdate('stable')", "resolveUpdate('dev')").length);
  assert.ok(inspect(discovery, 'return build &&', "await resolveUpdate('dev'); return build &&").length);
  const start = 'const target = source.target();';
  for (const extra of [
    "await resolveUpdate('dev');", "const other = resolveUpdate; await other('dev');",
    "await (await import('../update-check.ts'))['resolveUpdate']('dev');",
  ]) assert.ok(inspect(review, start, `${extra} ${start}`).length, extra);
  assert.ok(inspect(review, 'resolve?: typeof resolveUpdate;', 'resolve?: unknown;').length);
  assert.ok(inspect(review, 'resolve?: typeof resolveUpdate;', "resolve?: unknown; }; const leak = resolveUpdate('dev'); type Other = {").length);
  assert.ok(inspect(review, 'installedChannel, resolveUpdate', 'installedChannel, resolveUpdate, resolveUpdate as lookup').length);
  assert.ok(inspect(review, 'installedChannel, resolveUpdate', "installedChannel, resolveUpdate, 'resolveUpdate' as lookup").length);
  assert.ok(inspect(review, 'flow.reviewed =', "await deps.resolve?.('dev'); flow.reviewed =").length);
});

test('guidance cannot use the gateway even through a weakened predicate or a method exception', () => {
  assert.deepEqual(gatewayPolicy(sources.get(gateway)), []);
  assert.ok(inspect(gateway, 'return /^update-guidance', 'return /^other').length);
  assert.ok(inspect(gateway, 'if (isGuidancePath(', "if (request.method === 'POST' && isGuidancePath(").length);
});
