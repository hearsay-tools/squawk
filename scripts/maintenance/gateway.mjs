import { matches, name, parseSource, resolveAlias, same } from './source.mjs';

// Order is significant. No exception, tunnel lookup or early dispatch may precede
// these exits. Ignore denial text but require an unconditional error return.
const denied = [
  ['!target', 404], ['!loaded.host', 404], ['isNestedGatewayPath(target.normalizedPath)', 404],
  ['isCockpitAssetPath(target.normalizedPath)', 404], ['isPluginRoutePath(target.normalizedPath)', 404],
  ['isGatewayUpgradeRequest(request)', 400],
];
function denies(statement, [condition, status]) {
  const block = statement?.consequent?.body;
  const call = block?.[0]?.argument;
  return statement?.type === 'IfStatement' && !statement.alternate && matches(statement.test, condition) &&
    block?.length === 1 && block[0].type === 'ReturnStatement' && call?.callee?.name === 'gatewayErrorResponse' &&
    call.arguments[0].value === status && call.arguments[1].properties.every(p => p.value?.type === 'StringLiteral');
}

function gatewayDispatch(body) {
  const [target, missing, loaded, ...rest] = body;
  if (![missing, ...rest.slice(0, 5)].every((node, i) => denies(node, denied[i]))) return false;
  const checks = parseSource('policy.ts', `async function dispatch() {
    const target = parseGatewayTarget(request.url);
    const loaded = getHostById(deps.home, target.hostId);
    if (!deps.supervisor) { return mapHostStateToGatewayError('unreachable'); }
    const timeoutMs = options.connectTimeoutMs ?? GATEWAY_CONNECT_TIMEOUT_MS;
    const resolved = await resolveTunnelPortForRequest(deps.home, deps.supervisor, loaded.host, timeoutMs, request.signal);
    if (!resolved.ok) return resolved.response;
    const upperMethod = request.method.toUpperCase();
    const isReadMethod = upperMethod === 'GET' || upperMethod === 'HEAD';
    const responseHeadersTimeoutMs = isReadMethod ? (options.readHeadersTimeoutMs ?? GATEWAY_READ_HEADERS_TIMEOUT_MS)
      : (options.mutationHeadersTimeoutMs ?? GATEWAY_MUTATION_HEADERS_TIMEOUT_MS);
    const uploadIdleTimeoutMs = options.uploadIdleTimeoutMs ?? GATEWAY_UPLOAD_IDLE_TIMEOUT_MS;
    return forwardOverLoopback(request, resolved.localPort, target.upstreamPath, { uploadIdleTimeoutMs, responseHeadersTimeoutMs });
  }`).functions.get('dispatch');
  return same([target, loaded, ...rest.slice(5)], checks.body.body);
}

// Compare predicate bodies as parsed trees. A call to a weakened helper is not a guard.
const predicates = `
function forwardToConnectedHost() {
  const headers = new Headers(options.headers);
  const request = new Request(\`http://127.0.0.1\${upstreamPath}\`, {
    method: 'GET', headers, ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  return forwardOverLoopback(request, localPort, upstreamPath, {
    uploadIdleTimeoutMs: GATEWAY_UPLOAD_IDLE_TIMEOUT_MS,
    responseHeadersTimeoutMs: options.readHeadersTimeoutMs ?? GATEWAY_READ_HEADERS_TIMEOUT_MS,
  });
}
function decodeSegmentStrict() { try { return decodeURIComponent(segment); } catch { return null; } }
function parseGatewayTarget() {
  let parsed;
  try { parsed = new URL(requestUrl); } catch { return null; }
  const rawSegments = parsed.pathname.split('/');
  if (rawSegments.length < 7) return null;
  const s1 = decodeSegmentStrict(rawSegments[1]!);
  const s2 = decodeSegmentStrict(rawSegments[2]!);
  const s3 = decodeSegmentStrict(rawSegments[3]!);
  const hostId = decodeSegmentStrict(rawSegments[4]!);
  const s5 = decodeSegmentStrict(rawSegments[5]!);
  const s6 = decodeSegmentStrict(rawSegments[6]!);
  if (s1 !== 'api' || s2 !== 'v1' || s3 !== 'hosts' || hostId === null || s5 !== 'api' || s6 !== 'v1') { return null; }
  if (!hostIdSchema.safeParse(hostId).success) return null;
  const remotePath = \`/\${rawSegments.slice(5).join('/')}\`;
  const normalizedPath = new URL(\`http://127.0.0.1\${remotePath}\`).pathname;
  const normalizedDecoded = normalizedPath.split('/').map(tryDecodeSegment);
  if (normalizedDecoded[1] !== 'api' || normalizedDecoded[2] !== 'v1') return null;
  return { hostId, upstreamPath: \`\${remotePath}\${parsed.search}\`, normalizedPath };
}
function verifyGatewayPostConnect() {
  const verified = verifySavedHostConnected(home, entry.id, hostEntryFingerprint(entry), supervisor);
  if (verified.ok) return { ok: true, localPort: verified.localPort };
  if (verified.reason === 'missing' || verified.reason === 'fingerprint-mismatch') {
    supervisor.reconcile?.();
    return { ok: false, response: gatewayErrorResponse(404, { error: 'Unknown host.' }) };
  }
  const errState = verified.state === 'connected' ? 'unreachable' : verified.state;
  return { ok: false, response: mapHostStateToGatewayError(errState) };
}
async function resolveTunnelPortForRequest() {
  if (supervisor.syncHostEntry) { supervisor.syncHostEntry(entry); } else { supervisor.reconcile?.(); }
  const initial = resolveConnectedHostTunnel(entry, supervisor);
  if (initial.ok) { return { ok: true, localPort: initial.localPort }; }
  const outcome = await waitForEnsureConnected(supervisor, entry, timeoutMs, signal);
  if (outcome.kind === 'aborted') {
    return { ok: false, response: gatewayErrorResponse(502, { code: 'host-unreachable', error: 'Request aborted.' }) };
  }
  if (outcome.kind === 'timeout') {
    const state = outcome.snapshot?.state ?? 'unreachable';
    if (state === 'connected') { return verifyGatewayPostConnect(home, supervisor, entry); }
    return { ok: false, response: mapHostStateToGatewayError(state) };
  }
  if (!outcome.snapshot) { return { ok: false, response: gatewayErrorResponse(404, { error: 'Unknown host.' }) }; }
  if (outcome.snapshot.state !== 'connected') { return { ok: false, response: mapHostStateToGatewayError(outcome.snapshot.state) }; }
  return verifyGatewayPostConnect(home, supervisor, entry);
}
function isPluginRoutePath() { return /^plugins(?:[\\\\/]|$)/.test(comparedApiSegments(normalizedPath)[0] ?? ''); }
function isCockpitAssetPath() {
  const [root, kind] = comparedApiSegments(normalizedPath);
  return root === 'cockpit' && (kind === 'screens' || kind === 'components');
}
function isNestedGatewayPath() {
  let resolvedPath;
  try { resolvedPath = new URL(\`http://127.0.0.1\${normalizedPath}\`).pathname; } catch { return false; }
  const segments = resolvedPath.split('/').map(tryDecodeSegment);
  return segments.length >= 7 && segments[1] === 'api' && segments[2] === 'v1' && segments[3] === 'hosts'
    && segments[4]!.length > 0 && segments[5] === 'api' && segments[6] === 'v1';
}
function comparedApiSegments() {
  let resolvedPath;
  try { resolvedPath = new URL(\`http://127.0.0.1\${normalizedPath}\`).pathname; } catch { return []; }
  const [api, version, ...segments] = resolvedPath.split('/').filter(Boolean).map(segment => tryDecodeSegment(segment).toLowerCase());
  return api === 'api' && version === 'v1' ? segments : [];
}
function tryDecodeSegment() { try { return decodeURIComponent(segment); } catch { return segment; } }
function parseConnectionTokens() {
  const tokens = new Set();
  if (value === null || value === undefined) return tokens;
  const parts = Array.isArray(value) ? value : [value];
  for (const raw of parts) {
    for (const token of raw.split(',')) {
      const normalized = token.trim().toLowerCase();
      if (normalized.length > 0) tokens.add(normalized);
    }
  }
  return tokens;
}
function isGatewayUpgradeRequest() {
  const upgrade = request.headers.get('upgrade');
  if (upgrade !== null && upgrade.trim().length > 0) return true;
  return parseConnectionTokens(request.headers.get('connection')).has('upgrade');
}`;

export function gatewayPolicy(source) {
  const errors = [];
  for (const [key, fn] of parseSource('policy.ts', predicates).functions) {
    if (!same(source.functions.get(key)?.body, fn.body)) errors.push(`gateway predicate: ${key}`);
  }
  const dispatch = source.functions.get('handleHostGatewayRequest');
  if (!gatewayDispatch(dispatch?.body.body ?? [])) errors.push('gateway forwarding or refusal order changed');
  const sinks = source.calls.filter(({ node }) => ['forwardOverLoopback', 'httpRequest'].includes(name(node.callee)));
  const paths = sinks.map(({ owner, node }) => `${owner}:${name(node.callee)}`);
  if (!same(paths, ['forwardOverLoopback:httpRequest', 'forwardToConnectedHost:forwardOverLoopback', 'handleHostGatewayRequest:forwardOverLoopback']) ||
    !matches(sinks[0].node.arguments[0], `{ hostname: '127.0.0.1', port: localPort, method: request.method, path: upstreamPath,
      headers: prepared.headers, agent: false }`)) errors.push('gateway dispatch sites changed');
  return errors;
}

// The GET helper is passed as a default dependency, not called directly. Check
// every reference as well as each subsequent dispatch via the injected fetcher.
export const readAdapters = ['features/hosts/runs-index.ts', 'features/hosts/runs-search.ts'];
const indexTargets = {
  runReaderLoop: '/api/v1/workspace/events?runs=summary',
  fetchHostSnapshot: '/api/v1/workspace/runs-index',
};
function indexReads(source, calls) {
  return calls.length === 2 && Object.entries(indexTargets).every(([id, path]) => {
    const call = calls.find(({ owner }) => owner === id)?.node;
    return matches(call?.callee, 'this.opts.fetchHost') && call.arguments[1]?.value === path &&
      matches(resolveAlias(source, call.arguments[0]), 'this.checkAdmissionForRequest(tracked, reader.localPort)');
  });
}

function searchReads(source, calls) {
  const search = source.calls.filter(({ node }) => name(node.callee) === 'searchSingleHost');
  const build = parseSource('policy.ts', `function build() {
    const params = new URLSearchParams();
    params.set('q', query.q);
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    return \`/api/v1/workspace/runs-search?\${params.toString()}\`;
  }`).functions.get('build');
  return search.length === 1 && matches(resolveAlias(source, search[0].node.arguments[1]), 'buildSearchUpstreamPath(query)') &&
    same(source.functions.get('buildSearchUpstreamPath')?.body, build.body) && calls.length === 1 &&
    calls[0].owner === 'searchSingleHost' && matches(calls[0].node.callee, 'deps.fetchHost') &&
    matches(calls[0].node.arguments[0], 'tunnelPort') && matches(calls[0].node.arguments[1], 'upstreamPath');
}

export function connectedReads(source) {
  const helper = 'forwardToConnectedHost';
  const refs = source.references.get(helper) ?? [];
  const uses = refs.map(node => source.parentOf.get(node)).filter(p => p.type !== 'ImportSpecifier');
  const calls = source.calls.filter(({ node }) => name(node.callee) === 'fetchHost' || name(resolveAlias(source, node.callee)) === 'fetchHost');
  if (!readAdapters.includes(source.file)) {
    if (source.file === 'features/hosts/gateway.ts' && refs.length === 1 && uses[0]?.type === 'FunctionDeclaration' && !calls.length) return [];
    return refs.length || calls.length ? [`${source.file}: unreviewed gateway helper use`] : [];
  }
  return checkAdapter(source, uses, calls);
}

function checkAdapter(source, uses, calls) {
  const index = source.file === readAdapters[0];
  const expected = index ? 'options.fetchHost ?? forwardToConnectedHost' : 'deps.fetchHost ?? forwardToConnectedHost';
  const imported = source.imports.get('forwardToConnectedHost');
  const placement = source.parentOf.get(uses[0]);
  const field = index ? placement?.key : placement?.id;
  if (field?.name !== 'fetchHost' || imported?.from !== './gateway.ts' || imported.imported !== 'forwardToConnectedHost' || uses.length !== 1 || !matches(uses[0], expected) ||
    !(index ? indexReads(source, calls) : searchReads(source, calls))) return [`${source.file}: gateway read dispatch changed`];
  return [];
}
