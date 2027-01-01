import { isDeepStrictEqual } from 'node:util';
import { createWorkspaceRoutes, jsonZodValidator, paramZodValidator, queryZodValidator, type RouteContext } from '@hearsay-tools/squawk/plugin/feature';
import {
  hostMarketplaceQuerySchema, hostPackageBindingSchema, hostPackagesQuerySchema, hostPackageStartSchema,
  hostRouteParamsSchema, packageTargetSchema, parsePluginInstallSource, pluginIdSchema, pluginMarketplaceResponseSchema, pluginOperationSchema,
  pluginsInstalledResponseSchema, type HostMarketplaceQuery, type HostPackagesQuery, type HostPackageStart,
} from '@hearsay-tools/squawk/plugin/contract/hosts';
import { readResponseTextBounded, resolveConnectedHostTunnel } from './admission.ts';
import { isGatewayUpgradeRequest } from './gateway.ts';
import { getHostById, hostRevision } from './registry.ts';
import type { HostsRouteDeps } from './routes.ts';

const CHANGED = { error: 'Check the selected host and permissions again.' };
const READ_FAILED = { error: 'Could not read package information from the selected host. Try again.' };
const UNKNOWN = { error: 'The host did not confirm the result. Check installed plugins before trying again.' };
const ROOT = '/hosts/:id/packages';
type Call = { path: 'installed' | 'operations/current'; binding: HostPackagesQuery }
  | { path: 'marketplace'; binding: HostMarketplaceQuery }
  | { path: 'operations'; binding: HostPackageStart };

function admit(deps: HostsRouteDeps, id: string, binding: HostPackagesQuery) {
  if (!deps.capabilities().settingsAdmin) return;
  const { host, httpWarning } = getHostById(deps.home, id);
  if (!host?.installId || httpWarning !== undefined || hostRevision(host) !== binding.revision) return;
  const tunnel = resolveConnectedHostTunnel(host, deps.supervisorManager);
  const live = deps.supervisorManager?.getState(id);
  if (!tunnel.ok || !live?.remotePort || !live.remoteVersion || live.remoteInstallId !== host.installId || live.connectionId !== binding.connectionId) return;
  return { localPort: tunnel.localPort, peer: { installId: host.installId, port: live.remotePort, version: live.remoteVersion } };
}

type Admission = NonNullable<ReturnType<typeof admit>>;
function packageRequest({ localPort, peer }: Admission, call: Call, signal: AbortSignal) {
  const url = new URL(`http://127.0.0.1:${localPort}/api/v1/plugins/${call.path}`);
  if (call.path === 'marketplace') {
    if (call.binding.q !== undefined) url.searchParams.set('q', call.binding.q);
    if (call.binding.refresh) url.searchParams.set('refresh', '1');
  }
  const headers = new Headers({ 'x-hsq-package-peer': JSON.stringify(peer) });
  const { generation } = call.binding;
  if (generation) headers.set('x-hsq-package-generation', generation);
  const options: RequestInit = { headers, redirect: 'error', signal };
  if (call.path === 'operations') {
    headers.set('content-type', 'application/json');
    options.method = 'POST';
    options.body = JSON.stringify({ generation, peer, request: call.binding.request });
  }
  return new Request(url, options);
}

/** No upstream error text, response headers, host paths or child diagnostics cross this boundary. */
async function readReply(response: Response, call: Call, admission: Admission) {
  if (response.status !== (call.path === 'operations' ? 202 : 200) || !response.headers.get('content-type')?.startsWith('application/json')) {
    await response.body?.cancel();
    return;
  }
  const text = await readResponseTextBounded(response, 4 * 1024 * 1024);
  if (text === undefined) return;
  const target = packageTargetSchema.parse(JSON.parse(response.headers.get('x-hsq-package-target') ?? 'null'));
  if (target.port !== admission.peer.port || (call.binding.generation && target.generation !== call.binding.generation)) return;
  if (call.path.startsWith('operations') && !target.settingsAdmin) return;
  return { target, data: JSON.parse(text) as unknown };
}

function sameConnection(before: Admission, after: Admission | undefined) {
  return after && after.localPort === before.localPort && after.peer.port === before.peer.port && after.peer.version === before.peer.version;
}

async function exchange(c: RouteContext, deps: HostsRouteDeps, call: Call) {
  const id = c.req.param('id')!;
  const check = () => admit(deps, id, call.binding);
  const first = check();
  if (!first) return;
  // Cold discovery and manual refresh can spend ten seconds on the target before returning partial results.
  const timeout = call.path === 'marketplace' ? 15_000 : 10_000;
  const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(timeout)]);
  const send = deps.packageFetch ?? fetch;
  if (call.path === 'operations') {
    // Verify the live grant and peer before sending the reviewed request, even on a reused port.
    const probe = { path: 'installed', binding: call.binding } as const;
    try {
      const proof = await readReply(await send(packageRequest(first, probe, signal)), probe, first);
      if (!proof?.target.settingsAdmin || !pluginsInstalledResponseSchema.safeParse(proof.data).success || !sameConnection(first, check())) return;
    } catch { return; } // No POST has left this server yet.
  }
  const response = await send(packageRequest(first, call, signal));
  const reply = await readReply(response, call, first);
  if (!sameConnection(first, check())) throw new Error('Connection changed after dispatch');
  if (!reply && response.status !== 409) throw new Error('Unconfirmed package response');
  if (!reply && call.path === 'operations') {
    const proof = packageTargetSchema.parse(JSON.parse(response.headers.get('x-hsq-package-target') ?? 'null'));
    if (proof.generation !== call.binding.generation || proof.port !== first.peer.port) throw new Error('Unconfirmed refusal');
  }
  return reply;
}

function publicSource(source: { kind: string; url?: string | null; path?: string | undefined } | null) {
  return !source || (source.path === undefined && (!source.url || /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(source.url)));
}

/** The main cockpit must not offer a remote-supplied link or shell command on the strength of its shape alone. */
function publicListing({ npm, github, installSource, installCommand }: ReturnType<typeof pluginMarketplaceResponseSchema.parse>['entries'][number], cli: string) {
  if (npm) {
    const parsed = parsePluginInstallSource(npm.name);
    if (parsed?.kind !== 'npm' || parsed.name !== npm.name || npm.url !== `https://www.npmjs.com/package/${npm.name}`) return false;
  }
  if (github && (github.url !== `https://github.com/${github.fullName}` || github.fullName.includes('#') || !parsePluginInstallSource(github.url))) return false;
  if (!installSource || !installCommand) return installSource === null && installCommand === null;
  if (installSource !== (npm?.name ?? github?.url)) return false;
  const command = `${cli} plugins install ${installSource}`;
  const named = `${command} --name `;
  return installCommand === command || (installCommand.startsWith(named) && pluginIdSchema.safeParse(installCommand.slice(named.length)).success);
}

function publicOperation(data: unknown) {
  const operation = pluginOperationSchema.parse(data);
  if (operation.state === 'failed' && operation.error.message !== undefined) throw new Error('Private error');
  if (operation.state === 'succeeded' && operation.result.kind === 'review' && !publicSource(operation.result.review.source)) throw new Error('Private source');
  return operation;
}

function confirmsStart(operation: ReturnType<typeof publicOperation>, request: HostPackageStart['request']): boolean {
  return operation.state === 'running' && isDeepStrictEqual(operation.request, request);
}

export function createPackageRoutes(deps: HostsRouteDeps, cli: string) {
  return createWorkspaceRoutes()
    .use('/hosts/:id/packages/*', async (c, next) => {
      c.header('Cache-Control', 'no-store');
      const url = new URL(c.req.url);
      if (c.req.raw.method === 'HEAD' || isGatewayUpgradeRequest(c.req.raw) || url.pathname.includes('%') || (c.req.method === 'POST' && url.search)) {
        return c.json({ error: 'Invalid package request.' }, 400);
      }
      if (!deps.capabilities().settingsAdmin) return c.json(CHANGED, 409);
      await next();
    })
    .get(`${ROOT}/installed`, paramZodValidator(hostRouteParamsSchema), queryZodValidator(hostPackagesQuerySchema), async c => {
      try {
        const reply = await exchange(c, deps, { path: 'installed', binding: c.req.valid('query') });
        if (!reply) return c.json(CHANGED, 409);
        const installed = pluginsInstalledResponseSchema.parse(reply.data);
        if (!installed.plugins.every(row => publicSource(row.source))) return c.json(READ_FAILED, 502);
        return c.json({ ...installed, target: reply.target }, 200);
      } catch { return c.json(READ_FAILED, 502); }
    })
    .get(`${ROOT}/marketplace`, paramZodValidator(hostRouteParamsSchema), queryZodValidator(hostMarketplaceQuerySchema), async c => {
      try {
        const reply = await exchange(c, deps, { path: 'marketplace', binding: c.req.valid('query') });
        if (!reply) return c.json(CHANGED, 409);
        const listing = pluginMarketplaceResponseSchema.parse(reply.data);
        if (!listing.entries.every(entry => publicListing(entry, cli))) return c.json(READ_FAILED, 502);
        return c.json(listing, 200);
      } catch { return c.json(READ_FAILED, 502); }
    })
    .get(`${ROOT}/operations/current`, paramZodValidator(hostRouteParamsSchema), queryZodValidator(hostPackageBindingSchema), async c => {
      try {
        const reply = await exchange(c, deps, { path: 'operations/current', binding: c.req.valid('query') });
        if (!reply) return c.json(CHANGED, 409);
        return c.json(reply.data === null ? null : publicOperation(reply.data), 200);
      } catch { return c.json(READ_FAILED, 502); }
    })
    .post(`${ROOT}/operations`, paramZodValidator(hostRouteParamsSchema), jsonZodValidator(hostPackageStartSchema), async c => {
      try {
        const reply = await exchange(c, deps, { path: 'operations', binding: c.req.valid('json') });
        if (!reply) return c.json(CHANGED, 409);
        const operation = publicOperation(reply.data);
        if (!confirmsStart(operation, c.req.valid('json').request)) return c.json(UNKNOWN, 502);
        return c.json(operation, 202);
      } catch { return c.json(UNKNOWN, 502); }
    });
}
