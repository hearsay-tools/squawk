import { matches, name, parseSource, property, same } from './source.mjs';

// Order is significant. No exception, tunnel lookup or early dispatch may precede
// these exits. Ignore denial text but require an unconditional error return.
const denied = [
  ['!target', 404], ['!loaded.host', 404], ['isNestedGatewayPath(target.normalizedPath)', 404],
  ['isCockpitAssetPath(target.normalizedPath)', 404], ['isPluginRoutePath(target.normalizedPath)', 404],
  ['isGuidancePath(target.normalizedPath)', 404], ['isGatewayUpgradeRequest(request)', 400],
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
  if (![missing, ...rest.slice(0, denied.length - 1)].every((node, i) => denies(node, denied[i]))) return false;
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
  return same([target, loaded, ...rest.slice(denied.length - 1)], checks.body.body);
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
function isGuidancePath() {
  const [root] = comparedApiSegments(normalizedPath);
  return /^update-guidance(?:[\\\\/]|$)/.test(root ?? '');
}
function isCockpitAssetPath() {
  const [root, kind] = comparedApiSegments(normalizedPath);
  return root === 'cockpit' && (kind === 'screens' || kind === 'components');
}
function isNestedGatewayPath() {
  const path = comparedApiSegments(normalizedPath).join('/').replaceAll('\\\\', '/');
  if (/^hosts\\/+[^/]+\\/+packages(?:\\/|$)/.test(path)) return true;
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

// A role is allowed only inside a matched tree, not elsewhere in the function.
// This includes references which never appear as a callee (escape, reassignment,
// destructuring, .call, .apply). Type signatures are not executable references.
function closedRoles(source, roles, accepted) {
  for (const role of roles) {
    for (const node of source.references.get(role) ?? []) {
      let p = source.parentOf.get(node);
      if (['TSPropertySignature', 'TSFunctionType'].includes(p.type)) continue;
      while (p && !accepted.has(p)) p = source.parentOf.get(p);
      if (!p && !accepted.has(node)) return false;
    }
  }
  return true;
}

function imported(source, accepted, id, from) {
  const link = source.imports.get(id);
  const specs = new Set(source.references.get(id)?.map(node => source.parentOf.get(node)).filter(p => p.type === 'ImportSpecifier'));
  if (link?.from !== from || link.imported !== id || link.typeOnly || specs.size !== 1) return false;
  accepted.add([...specs][0]);
  return true;
}

// Compare only the statements carrying admission, defaults, targets and
// requests. Timer setup and response handling cannot use the tracked values.
function stage(accepted, statements, expected) {
  const policy = parseSource('policy.ts', `async function check() { ${expected} }`);
  if (!same(statements, policy.functions.get('check').body.body)) return false;
  for (const statement of statements) accepted.add(statement);
  return true;
}

function indexOwners(source, accepted) {
  const methods = ['constructor', 'verifyAdmissionOrDrop', 'checkAdmissionForRequest', 'runReaderLoop', 'fetchHostSnapshot'];
  const owner = source.parentOf.get(source.functions.get('constructor'));
  if (source.parentOf.get(owner)?.id?.name !== 'HostRunsIndexManager') return false;
  for (const id of methods) {
    const fn = source.functions.get(id);
    if (source.parentOf.get(fn) !== owner || fn.static || fn.computed) return false;
    accepted.add(fn.key);
  }
  // The same verifier also handles a disconnected reader and a retry. Neither
  // invocation may become a replacement definition or an escaped reference.
  const other = source.calls.filter(({ owner, node }) => ['onReaderEndedWhileConnected', 'scheduleRetry'].includes(owner) &&
    matches(node, 'this.verifyAdmissionOrDrop(tracked)'));
  if (!same(other.map(call => call.owner), ['onReaderEndedWhileConnected', 'scheduleRetry'])) return false;
  for (const call of other) accepted.add(call.node);
  return true;
}

function indexAdmission(source, accepted) {
  const verify = source.functions.get('verifyAdmissionOrDrop');
  const check = source.functions.get('checkAdmissionForRequest');
  return imported(source, accepted, 'verifySavedHostConnected', './admission.ts') &&
    same(verify?.params.map(name), ['tracked']) && same(check?.params.map(name), ['tracked', 'expectedPort']) &&
    stage(accepted, verify.body.body, `
      const verified = verifySavedHostConnected(this.home, tracked.id, tracked.fingerprint, this.supervisor);
      if (verified.ok) return { status: 'ok', localPort: verified.localPort };
      if (verified.reason === 'missing' || verified.reason === 'fingerprint-mismatch') {
        this.dropHost(tracked.id);
        this.emitImmediately(tracked.id, true, true);
        return { status: 'dropped' };
      }
      return { status: verified.reason };
    `) && stage(accepted, check.body.body, `
      const checked = this.verifyAdmissionOrDrop(tracked);
      if (checked.status !== 'ok') return undefined;
      if (expectedPort !== undefined && checked.localPort !== expectedPort) return undefined;
      return checked.localPort;
    `);
}

function indexDefaults(source, accepted) {
  const ctor = source.functions.get('constructor');
  const init = ctor?.body.body[2]?.expression;
  if (init?.operator !== '=' || !matches(init.left, 'this.opts') || ctor.params[3]?.left?.name !== 'options' || !matches(ctor.params[3].right, '{}')) return false;
  const field = property(init.right, 'fetchHost');
  if (!matches(field, 'options.fetchHost ?? forwardToConnectedHost') ||
    init.right.properties.some(p => p.type !== 'ObjectProperty' || p.computed)) return false;
  accepted.add(source.parentOf.get(field));
  // The options object must not be replaced or passed on to another caller.
  return source.references.get('opts').every(node => {
    const member = source.parentOf.get(node);
    if (member.type === 'ClassProperty') return !member.value;
    const access = source.parentOf.get(member);
    return member === init.left || (access.type === 'MemberExpression' && access.object === member && !access.computed);
  });
}

function indexReads(source, accepted) {
  const loop = source.functions.get('runReaderLoop');
  const snapshot = source.functions.get('fetchHostSnapshot');
  const stream = loop?.body.body[2]?.block?.body;
  const refresh = snapshot?.body.body;
  const admit = 'const admittedPort = this.checkAdmissionForRequest(tracked, reader.localPort);';
  return indexOwners(source, accepted) && indexDefaults(source, accepted) && indexAdmission(source, accepted) &&
    [loop, snapshot].every(fn => same(fn.params.map(name), ['tracked', 'reader'])) &&
    stage(accepted, stream?.slice(0, 2), `${admit} if (admittedPort === undefined) return;`) &&
    stage(accepted, stream?.slice(3, 4), `const res = await this.opts.fetchHost(admittedPort, '/api/v1/workspace/events?runs=summary', {
      signal: reader.abort.signal, headers: { accept: 'text/event-stream' },
      readHeadersTimeoutMs: this.opts.streamReadyTimeoutMs > 0 ? this.opts.streamReadyTimeoutMs : undefined,
    });`) &&
    stage(accepted, refresh.slice(0, 2), `${admit} if (admittedPort === undefined) return undefined;`) &&
    stage(accepted, refresh[4]?.block?.body.slice(1, 2), `const res = await this.opts.fetchHost(admittedPort, '/api/v1/workspace/runs-index', {
      signal: timed.controller.signal, headers: { accept: 'application/json', ...(validator && { 'if-none-match': validator }) },
      readHeadersTimeoutMs: this.opts.snapshotTimeoutMs,
    });`) && closedRoles(source, ['admittedPort', 'checkAdmissionForRequest', 'verifyAdmissionOrDrop', 'verifySavedHostConnected'], accepted);
}

function searchPath(source, accepted) {
  const build = source.functions.get('buildSearchUpstreamPath');
  const search = source.functions.get('searchConnectedHosts');
  if (!build?.id || !search?.id) return false;
  accepted.add(build.id);
  return same(build?.params.map(name), ['query']) && same(search?.params.map(name), ['query', 'deps']) &&
    stage(accepted, build.body.body, `
      const params = new URLSearchParams();
      params.set('q', query.q);
      if (query.limit !== undefined) params.set('limit', String(query.limit));
      return \`/api/v1/workspace/runs-search?\${params.toString()}\`;
    `) && stage(accepted, search.body.body.slice(0, 7), `
      const loaded = readHostsRegistry(deps.home);
      if (loaded.hosts.length === 0) {
        return { runs: [], truncated: [], unanswered: [], ...(loaded.httpWarning !== undefined ? { warning: loaded.httpWarning } : {}) };
      }
      const upstreamPath = buildSearchUpstreamPath(query);
      const timeoutMs = deps.timeoutMs ?? HOST_RUNS_SEARCH_TIMEOUT_MS;
      const maxResponseBytes = deps.maxResponseBytes ?? HOST_RUNS_SEARCH_MAX_RESPONSE_BYTES;
      const fetchHost = deps.fetchHost ?? forwardToConnectedHost;
      const settled = await Promise.all(loaded.hosts.map(entry => searchSingleHost(entry, upstreamPath, {
        supervisorManager: deps.supervisorManager, requestSignal: deps.requestSignal, timeoutMs, maxResponseBytes, fetchHost,
      })));
    `);
}

function searchReads(source, accepted) {
  const single = source.functions.get('searchSingleHost');
  if (!single?.id || !same(single.params.map(name), ['entry', 'upstreamPath', 'deps'])) return false;
  accepted.add(single.id);
  accepted.add(single.params[1]);
  const body = single.body.body;
  return imported(source, accepted, 'resolveConnectedHostTunnel', './admission.ts') && searchPath(source, accepted) &&
    stage(accepted, body.slice(0, 4), `
      const admitted = resolveConnectedHostTunnel(entry, deps.supervisorManager);
      if (!admitted.ok) {
        return { kind: 'unanswered', entry,
          unanswered: { hostId: entry.id, label: entry.label, state: admitted.state, reason: 'not-connected' } };
      }
      const state = 'connected';
      const tunnelPort = admitted.localPort;
    `) && stage(accepted, body.find(s => s.type === 'TryStatement')?.block.body.slice(0, 1), `
      const res = await deps.fetchHost(tunnelPort, upstreamPath, {
        signal: combinedController.signal, headers: { accept: 'application/json' }, readHeadersTimeoutMs: deps.timeoutMs,
      });
    `) && closedRoles(source, ['buildSearchUpstreamPath', 'searchSingleHost', 'upstreamPath', 'admitted', 'tunnelPort', 'resolveConnectedHostTunnel'], accepted) &&
    source.references.get('deps').every(node => {
      const p = source.parentOf.get(node);
      return p.params?.includes(node) || (p.type === 'MemberExpression' && p.object === node && !p.computed);
    });
}

function gatewayDefinition(source, refs) {
  const fn = source.functions.get('forwardToConnectedHost');
  if (refs.length !== 1 || refs[0] !== fn?.id || fn.params.length !== 3) return false;
  const [port, path, options] = fn.params;
  return port.name === 'localPort' && path.name === 'upstreamPath' && options.left?.name === 'options' && matches(options.right, '{}');
}

function approvedReads(source) {
  const helper = 'forwardToConnectedHost';
  const refs = source.references.get(helper) ?? [];
  const fetchers = source.references.get('fetchHost') ?? [];
  if (source.file === 'features/hosts/gateway.ts') return !fetchers.length && gatewayDefinition(source, refs);
  if (readAdapters.includes(source.file)) {
    const accepted = new Set();
    const reads = source.file === readAdapters[0] ? indexReads : searchReads;
    return imported(source, accepted, helper, './gateway.ts') && reads(source, accepted) &&
      closedRoles(source, [helper, 'fetchHost'], accepted);
  }
  if (refs.length) return false;
  if (source.file !== 'features/hosts/routes.ts') return !fetchers.length;
  const field = source.parentOf.get(fetchers[0]);
  const call = source.parentOf.get(source.parentOf.get(field));
  return fetchers.length === 1 && matches(call, `searchConnectedHosts(query, {
    home, supervisorManager, requestSignal: c.req.raw.signal, timeoutMs: hostSearchTimeoutMs, fetchHost: hostSearchFetch,
  })`);
}

export function connectedReads(source) {
  return approvedReads(source) ? [] : [`${source.file}: unreviewed gateway read dispatch`];
}
