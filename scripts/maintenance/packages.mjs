import { matches, parseSource, same } from './source.mjs';

// Closed AST policies, independent of the checkout being checked. Match complete
// decisions: a valid call in dead code cannot stand in for the actual dispatch.
const main = `
function admit(deps, id, binding) {
  if (!deps.capabilities().settingsAdmin) return;
  const { host, httpWarning } = getHostById(deps.home, id);
  if (!host?.installId || httpWarning !== undefined || hostRevision(host) !== binding.revision) return;
  const tunnel = resolveConnectedHostTunnel(host, deps.supervisorManager);
  const live = deps.supervisorManager?.getState(id);
  if (!tunnel.ok || !live?.remotePort || !live.remoteVersion || live.remoteInstallId !== host.installId || live.connectionId !== binding.connectionId) return;
  return { localPort: tunnel.localPort, peer: { installId: host.installId, port: live.remotePort, version: live.remoteVersion } };
}
function packageRequest({ localPort, peer }, call, signal) {
  const url = new URL(\`http://127.0.0.1:\${localPort}/api/v1/plugins/\${call.path}\`);
  if (call.path === 'marketplace') {
    if (call.binding.q !== undefined) url.searchParams.set('q', call.binding.q);
    if (call.binding.refresh) url.searchParams.set('refresh', '1');
  }
  const headers = new Headers({ 'x-hsq-package-peer': JSON.stringify(peer) });
  const { generation } = call.binding;
  if (generation) headers.set('x-hsq-package-generation', generation);
  const options = { headers, redirect: 'error', signal };
  if (call.path === 'operations') {
    headers.set('content-type', 'application/json');
    options.method = 'POST';
    options.body = JSON.stringify({ generation, peer, request: call.binding.request });
  }
  return new Request(url, options);
}
async function readReply(response, call, admission) {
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
function sameConnection(before, after) {
  return after && after.localPort === before.localPort && after.peer.port === before.peer.port && after.peer.version === before.peer.version;
}
async function exchange(c, deps, call) {
  const id = c.req.param('id')!;
  const check = () => admit(deps, id, call.binding);
  const first = check();
  if (!first) return;
  // Cold discovery and manual refresh can spend ten seconds on the target before returning partial results.
  const timeout = call.path === 'marketplace' ? 15_000 : 10_000;
  const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(timeout)]);
  const send = deps.packageFetch ?? fetch;
  if (call.path === 'operations') {
    const probe = { path: 'installed', binding: call.binding } as const;
    try {
      const proof = await readReply(await send(packageRequest(first, probe, signal)), probe, first);
      if (!proof?.target.settingsAdmin || !pluginsInstalledResponseSchema.safeParse(proof.data).success || !sameConnection(first, check())) return;
    } catch { return; }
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
function createPackageRoutes(deps, cli) {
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
    .get(\`\${ROOT}/installed\`, paramZodValidator(hostRouteParamsSchema), queryZodValidator(hostPackagesQuerySchema), async c => {
      try {
        const reply = await exchange(c, deps, { path: 'installed', binding: c.req.valid('query') });
        if (!reply) return c.json(CHANGED, 409);
        const installed = pluginsInstalledResponseSchema.parse(reply.data);
        if (!installed.plugins.every(row => publicSource(row.source))) return c.json(READ_FAILED, 502);
        return c.json({ ...installed, target: reply.target }, 200);
      } catch { return c.json(READ_FAILED, 502); }
    })
    .get(\`\${ROOT}/marketplace\`, paramZodValidator(hostRouteParamsSchema), queryZodValidator(hostMarketplaceQuerySchema), async c => {
      try {
        const reply = await exchange(c, deps, { path: 'marketplace', binding: c.req.valid('query') });
        if (!reply) return c.json(CHANGED, 409);
        const listing = pluginMarketplaceResponseSchema.parse(reply.data);
        if (!listing.entries.every(entry => publicListing(entry, cli))) return c.json(READ_FAILED, 502);
        return c.json(listing, 200);
      } catch { return c.json(READ_FAILED, 502); }
    })
    .get(\`\${ROOT}/operations/current\`, paramZodValidator(hostRouteParamsSchema), queryZodValidator(hostPackageBindingSchema), async c => {
      try {
        const reply = await exchange(c, deps, { path: 'operations/current', binding: c.req.valid('query') });
        if (!reply) return c.json(CHANGED, 409);
        return c.json(reply.data === null ? null : publicOperation(reply.data), 200);
      } catch { return c.json(READ_FAILED, 502); }
    })
    .post(\`\${ROOT}/operations\`, paramZodValidator(hostRouteParamsSchema), jsonZodValidator(hostPackageStartSchema), async c => {
      try {
        const reply = await exchange(c, deps, { path: 'operations', binding: c.req.valid('json') });
        if (!reply) return c.json(CHANGED, 409);
        const operation = publicOperation(reply.data);
        if (!confirmsStart(operation, c.req.valid('json').request)) return c.json(UNKNOWN, 502);
        return c.json(operation, 202);
      } catch { return c.json(UNKNOWN, 502); }
    });
}`;

const tunnel = `
function resolveConnectedHostTunnel(
  entry,
  supervisor,
) {
  if (!supervisor) {
    return { ok: false, state: 'unreachable', reason: 'not-connected' };
  }
  const trackedFingerprint = supervisor.getTrackedFingerprint(entry.id);
  if (trackedFingerprint !== hostEntryFingerprint(entry)) {
    return { ok: false, state: 'unreachable', reason: 'fingerprint-mismatch' };
  }
  const snapshot = supervisor.getState(entry.id);
  const state = snapshot?.state ?? 'unreachable';
  const localPort = supervisor.getTunnelPort(entry.id);
  if (state !== 'connected' || localPort === undefined) {
    return { ok: false, state, reason: 'not-connected' };
  }
  return { ok: true, localPort };
}`;

const target = `
function createPluginMarketplaceRoutes({ discovery, management, settingsAdmin, localHandoff, identity }) {
  const currentIdentity = () => {
    try { return identity?.(); } catch { return undefined; }
  };
  const matchesPeer = (peer) => {
    const parsed = packagePeerSchema.safeParse(peer);
    const live = currentIdentity();
    return parsed.success && live && !localHandoff() && live.port === parsed.data.port
      && live.version === parsed.data.version && live.installId === parsed.data.installId ? live : undefined;
  };
  function proof(c) {
    const exchange = c.req.header('x-hsq-package-peer');
    const expected = c.req.header('x-hsq-package-generation');
    if (exchange === undefined) {
      const live = currentIdentity();
      if (!live || !settingsAdmin() || (expected && expected !== live.generation)) return;
      return { header: 'x-hsq-package-generation', value: live.generation };
    }
    let peer;
    try { peer = JSON.parse(exchange); } catch { return; }
    const live = matchesPeer(peer);
    if (!live || (expected !== undefined && expected !== live.generation)) return;
    const value = JSON.stringify({ generation: live.generation, port: live.port, settingsAdmin: settingsAdmin() });
    return { header: 'x-hsq-package-target', value };
  }
  const view = () => ({ hostDetails: localHandoff() });
  const app = new Hono();
  for (const path of ['/plugins/marketplace', '/plugins/installed', ...OPERATION_PATHS]) {
    app.use(path, async (c, next) => {
      c.header('Cache-Control', 'no-store');
      if (!c.req.raw.headers.has('x-hsq-package-peer') && !c.req.raw.headers.has('x-hsq-package-main')) return next();
      const before = proof(c);
      if (!before) return c.json({ error: 'Check the package target again.' }, 409);
      await next();
      if (before.value !== proof(c)?.value) {
        c.res = c.json({ error: 'The package target changed.' }, c.req.method === 'POST' ? 502 : 409);
        return;
      }
      c.header(before.header, before.value);
    });
  }
  for (const path of OPERATION_PATHS) app.use(path, async (c, next) => settingsAdmin() ? next() : c.json({ error: DISABLED }, 409));
  return app
    .get('/plugins/marketplace', queryZodValidator(pluginMarketplaceQuerySchema), async c => {
      const { q, refresh } = c.req.valid('query');
      return c.json(await discovery.browse(q ?? '', refresh === '1'));
    })
    .get('/plugins/installed', c => c.json(management.installed(view())))
    .get('/plugins/operations/current', c => c.json(management.current(view())))
    .post('/plugins/operations', jsonZodValidator(pluginStartSchema), c => {
      const body = c.req.valid('json');
      if ('request' in body) {
        const live = body.peer ? matchesPeer(body.peer) : currentIdentity();
        if (!live || live.generation !== body.generation) return c.json({ error: 'Package target changed.' }, 409);
      } else if (c.req.header('x-hsq-package-peer') !== undefined || c.req.header('x-hsq-package-main') !== undefined) {
        return c.json({ error: 'Missing package target.' }, 400);
      }
      if (!settingsAdmin()) return c.json({ error: DISABLED }, 409);
      const answer = management.start('request' in body ? body.request : body, view());
      return answer.ok ? c.json(answer.operation, 202) : c.json({ error: answer.error }, 409);
    });
}`;

const inspection = `
async function inspectUpdate(id, context, expectEntry?) {
  assertSplitHome(context.home);
  const inspect = () => inspectInstalled(id, context, expectEntry);
  return expectEntry === undefined ? inspect() : withPluginsLock(context, inspect);
}
function inspectInstalled(id, context, expectEntry?) {
  const installed = () => checkedEntry(context, readManifestForMutation(context.home), id, 'update', expectEntry);
  return withCandidate(context, requestForSource(installed().source), candidate => {
    const previous = installed();
    assertSamePackage(previous, candidate);
    return {
      ...reviewedPackage(id, candidate),
      previous: { version: previous.version, ...(previous.digest === undefined ? {} : { digest: previous.digest }) },
      unchanged: compareRelease(context.home, previous, candidate.digest).unchanged,
    };
  });
}
async function withCandidate(context, request, use) {
  const stage = realpathSync(mkdtempSync(join(tmpdir(), 'hsq-plugin-inspect-')));
  const stopping = new AbortController();
  let stoppedBy;
  const stop = (signal) => {
    stoppedBy ??= signal;
    stopping.abort();
  };
  for (const signal of STOP_SIGNALS) process.on(signal, stop);
  const run = (command, args, options) => (context.run ?? runCommand)(command, args, { ...options, signal: stopping.signal });
  try {
    const candidate = await buildCandidate({ ...context, run }, request, stage);
    await context.onStep?.('staged');
    return use(candidate);
  } finally {
    for (const signal of STOP_SIGNALS) process.removeListener(signal, stop);
    try {
      rmSync(stage, { recursive: true, force: true });
    } finally {
      if (stoppedBy) process.kill(process.pid, stoppedBy);
    }
  }
}`;

const staging = `
function requestForSource(source) {
  switch (source.kind) {
    case 'git': return source.ref === undefined ? { kind: 'git', url: source.url } : { kind: 'git', url: source.url, ref: source.ref };
    case 'folder': return { kind: 'folder', path: source.spec };
    case 'tarball': return { kind: 'tarball', path: source.spec };
    case 'npm': return { kind: 'npm', spec: source.spec };
  }
}
async function stagePluginSource(request, stage, options) {
  const root = join(stage, 'package');
  switch (request.kind) {
    case 'git': return { root, source: await stageGit(request.url, request.ref, root, options) };
    case 'folder': return { root, source: stageFolder(request.path, root, [stage, options.store ?? stage]) };
    case 'tarball': return { root, source: stageTarball(request.path, root) };
    case 'npm': return { root, source: await stageNpm(request.spec, stage, root, options) };
  }
}`;

const installer = `
async function withPluginsLock<T>(context: PluginCommandContext, operation: () => Promise<T>): Promise<T> {
  const { home } = context;
  const activity = beginPackageActivity(home);
  try {
    const path = assertHomePath(home.data, pluginsLockPath(home));
    privateDirectory(home.installedPlugins);
    const deadline = Date.now() + (context.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
    for (;;) {
      const owner = tryTakeLock(home, path);
      if (owner === undefined) break;
      if (Date.now() >= deadline) {
        throw new PluginCommandError(\`Another \\\`hsq plugins\\\` command (pid \${owner.pid}) holds \${path}. Wait for it to finish, then try again.\`, 'locked');
      }
      await sleep(50);
    }
    try {
      return await operation();
    } finally {
      releaseLock(home, path);
    }
  } finally { activity.release(); }
}

async function installPlugin(sourceText: string, options: InstallOptions, context: PluginCommandContext): Promise<InstalledResult> {
  assertNotInTaskContext(context.env, 'install');
  assertSplitHome(context.home);
  const request = parseInstallRequest(sourceText, options.name, context.cwd);
  return withPluginsLock(context, async () => {
    readManifestForMutation(context.home);
    const warn = warnOnce(context);
    cleanBeforeCommand(context, warn);
    const candidate = await stageCandidate(context, request, options.expectDigest);
    try {
      const result = await installCandidate(context, candidate, options);
      prunePluginReleases(context.home, warn);
      return result;
    } finally {
      removeTree(context.home, candidate.stage);
    }
  });
}


function assertSplitHome(home) {
  if (home.layout === 'legacy') {
    throw new PluginCommandError(\`This Squawk home (\${home.root}) uses the legacy layout, where installed and manual plugins share one folder. \`
      + 'Installed plugins need the split home layout.', 'legacy-home');
  }
}
function readManifestForMutation(home) {
  const read = readPluginsManifest(home);
  if (read.kind === 'absent') return EMPTY_PLUGINS_MANIFEST;
  if (read.kind === 'ok') return read.manifest;
  throw new PluginCommandError(\`\${home.pluginsManifest} is invalid: \${read.error}. Squawk changes no installed plugin until it is valid; \`
    + 'restore it with \`hsq backup restore plugins.json\`.', 'manifest-invalid');
}
function installedEntry(manifest, id) {
  return Object.hasOwn(manifest.plugins, id) ? manifest.plugins[id] : undefined;
}
function checkedEntry(context, manifest, id, verb, expected?) {
  const entry = installedEntry(manifest, id);
  if (!entry) throw notInstalled(context, id, verb);
  if (expected !== undefined && pluginEntryRevision(entry) !== expected) {
    throw new PluginCommandError(\`Installed plugin "\${id}" changed. Review it again.\`, 'digest-mismatch');
  }
  return entry;
}
async function buildCandidate(context, request, stage, expectDigest?) {
  try {
    const options = { run: context.run ?? runCommand, env: context.env, store: assertHomePath(context.home.data, context.home.installedPlugins) };
    const { root, source } = await stagePluginSource(request, stage, options);
    assertStagedTree(root);
    const digest = pluginTreeDigest(root);
    assertExpectedDigest(digest, expectDigest);
    const manifest = assertAcceptedManifest(root, squawkVersion(context));
    return { stage, root, manifest, source, digest };
  } catch (error) {
    throw refusal(error);
  }
}
function reviewedPackage(id, { manifest, source, digest }) {
  return { id, packageName: manifest.name, version: manifest.version, squawkEngine: manifest.squawkEngine, entry: manifest.entry, source, digest };
}
function assertSamePackage(previous, { manifest }) {
  if (manifest.name === previous.packageName) return;
  throw new PluginCommandError(\`The source of plugin "\${previous.id}" now holds package \${manifest.name}, not \${previous.packageName}; nothing changed.\`, 'package-refused');
}
function compareRelease(home, previous, digest) {
  const state = inspectInstalledRelease(home, previous);
  return { state, unchanged: digest === previous.digest && hasTrustRecord(previous) && state === 'intact' };
}
function existingDigest(path) { try { return pluginTreeDigest(path); } catch { return undefined; } }
function inspectInstalledRelease(home, entry) {
  const path = assertHomePath(home.data, installedReleasePath(home, entry));
  if (!pathExists(path)) return 'missing';
  if (entry.digest === undefined) return 'changed';
  return existingDigest(path) === entry.digest ? 'intact' : 'changed';
}
function commitManifest(home, change) {
  const store = new HomeStore(home);
  store.transaction(() => {
    const next = change(readManifestForMutation(home));
    store.writeJson(home.pluginsManifest, next);
  }, [home.pluginsManifest]);
}
async function updatePlugins(id, options, context) {
  assertNotInTaskContext(context.env, 'update');
  assertSplitHome(context.home);
  return withPluginsLock(context, async () => {
    const manifest = readManifestForMutation(context.home);
    const entries = id !== undefined ? [checkedEntry(context, manifest, id, 'update', options.expectEntry)]
      : Object.values(manifest.plugins).sort((a, b) => (a.id < b.id ? -1 : 1));
    const warn = warnOnce(context);
    cleanBeforeCommand(context, warn);
    const results = [];
    for (const entry of entries) results.push(await updateOne(context, entry, options));
    if (results.some(result => result.outcome === 'updated')) prunePluginReleases(context.home, warn);
    return results;
  });
}
async function removePlugin(id, context, expectEntry?) {
  assertNotInTaskContext(context.env, 'remove');
  assertSplitHome(context.home);
  return withPluginsLock(context, async () => {
    const manifest = readManifestForMutation(context.home);
    const previous = checkedEntry(context, manifest, id, 'remove', expectEntry);
    cleanOrphanStages(context.home);
    commitManifest(context.home, current => {
      checkedEntry(context, current, id, 'remove', pluginEntryRevision(previous));
      return withoutEntry(current, id);
    });
    const pruned = prunePluginReleases(context.home, line => context.io.err(line));
    return { id, kept: pruned.kept.filter(key => key.startsWith(\`\${id}/\`)), pruneSkipped: pruned.skipped };
  });
}`;

const command = `
function commandArguments(request) {
  switch (request.action) {
    case 'review-install': return ['plugins', 'inspect', request.source, ...named(request.name), '--json'];
    case 'review-update': return ['plugins', 'inspect', '--update', request.id, ...expected(request.expectEntry), '--json'];
    case 'install': return ['plugins', 'install', request.source, ...named(request.name), ...accepted(request.expectDigest), '--json'];
    case 'update': return ['plugins', 'update', request.id, ...expected(request.expectEntry), ...accepted(request.expectDigest), '--json'];
    case 'remove': return ['plugins', 'remove', request.id, ...expected(request.expectEntry), '--json'];
  }
}`;

const cli = `
function parseManagement(argv) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true, strict: true,
    options: {
      yes: { type: 'boolean', short: 'y' }, name: { type: 'string' }, json: { type: 'boolean' },
      update: { type: 'string' }, 'expect-digest': { type: 'string' }, 'expect-entry': { type: 'string' },
    },
  });
  const verb = positionals[0] as ManagementVerb;
  const [, positional, extra] = positionals;
  if (extra !== undefined) throw new Error(\`unexpected argument: \${extra}\`);
  assertOptionVerbs(verb, values);
  if (values.update !== undefined && (positional !== undefined || values.name !== undefined)) throw new Error('--update <id> takes no <source> and no --name');
  const target = positional ?? values.update;
  if (target === undefined && verb !== 'update') throw new Error(\`hsq plugins \${verb} needs \${TARGET_TEXT[verb]}\`);
  assertDigest('expect-digest', values['expect-digest'], target);
  assertDigest('expect-entry', values['expect-entry'], verb === 'inspect' ? values.update : target);
  return {
    verb, target, inspectUpdate: values.update !== undefined, yes: values.yes === true, json: values.json === true,
    name: values.name, expectDigest: values['expect-digest'], expectEntry: values['expect-entry'],
  };
}
async function runManagement(argv, args, context) {
  try {
    const result = await MANAGEMENT[args.verb](args, context);
    if (args.json) context.io.out(JSON.stringify(result.value, null, 2));
    else result.print();
    return result.exitCode;
  } catch (error) {
    const { code, message, exitCode } = pluginFailure(error);
    printJsonFailure(argv, context.io, code, message);
    context.io.err(message);
    return exitCode;
  }
}
async function updateCommand(args, context) {
  const { updatePlugins } = await import('./installer.ts');
  const entry = args.expectEntry === undefined ? {} : { expectEntry: args.expectEntry };
  const value = await updatePlugins(args.target, { ...trustOptions(args), ...entry }, context);
  const failed = value.find(result => result.outcome === 'failed');
  return { value, exitCode: failed?.outcome === 'failed' ? failed.exitCode : 0, print: () => {
    if (value.length === 0) context.io.out('No installed plugin to update.');
    for (const result of value) printUpdate(context.io, result);
  } };
}
async function installCommand(args, context) {
  const { installPlugin } = await import('./installer.ts');
  const value = await installPlugin(args.target!, { ...trustOptions(args), ...nameOption(args) }, context);
  return { value, exitCode: 0, print: () => context.io.out(\`Installed plugin "\${value.id}" (\${value.packageName}@\${value.version}, \${value.digest}). Restart \\\`hsq serve\\\` to load it.\`) };
}
async function removeCommand(args, context) {
  const { removePlugin } = await import('./installer.ts');
  const value = await removePlugin(args.target!, context, args.expectEntry);
  return { value, exitCode: 0, print: () => {
    context.io.out(\`Removed plugin "\${value.id}". Restart \\\`hsq serve\\\` to unload it.\`);
    for (const key of value.kept) context.io.out(\`Kept \${key}: a running Squawk process uses it. The next \\\`hsq plugins\\\` install, update or remove after it exits removes it.\`);
  } };
}
async function inspectCommand(args, context) {
  const { inspectSource, inspectUpdate, inspectionLines } = await import('./inspection.ts');
  const value = args.inspectUpdate ? await inspectUpdate(args.target!, context, args.expectEntry) : await inspectSource(args.target!, nameOption(args), context);
  return { value, exitCode: 0, print: () => { for (const line of inspectionLines(value, context, args.name)) context.io.out(line); } };
}`;

// Each function must be a top-level declaration, not a local replacement or
// a second definition hidden by the parser's name index.
function decisions(source, policy) {
  const expected = parseSource('policy.ts', policy);
  for (const [id, fn] of expected.functions) {
    if (expected.parentOf.get(fn).type !== 'Program') continue; // Covered by the enclosing declaration.
    const actual = source.functions.get(id);
    const parent = source.parentOf.get(actual);
    const declarations = source.references.get(id)?.filter(node => source.parentOf.get(node)?.type === 'FunctionDeclaration');
    if (declarations?.length !== 1 || !['Program', 'ExportNamedDeclaration'].includes(parent?.type) || !same(actual, fn)) {
      throw new Error(`package policy: ${source.file} ${id} changed`);
    }
  }
}

function linked(source, from, names) {
  for (const id of names.split(' ')) {
    const link = source.imports.get(id);
    if (link?.from !== from || link.imported !== id || link.typeOnly) throw new Error(`package policy: ${source.file} import ${id}`);
  }
}

export function directPackages(files) {
  const routes = files.get('features/hosts/package-routes.ts');
  linked(routes, './admission.ts', 'resolveConnectedHostTunnel readResponseTextBounded');
  linked(routes, './registry.ts', 'hostRevision getHostById');
  linked(routes, './gateway.ts', 'isGatewayUpgradeRequest');
  decisions(routes, main);
  decisions(files.get('features/hosts/admission.ts'), tunnel);
  decisions(files.get('server/plugin-marketplace-routes.ts'), target);
}

export const writerFiles = ['plugin/cli.ts', 'plugin/installer.ts', 'plugin/inspection.ts', 'plugin/sources.ts', 'plugin-marketplace/manage/command.ts', 'plugin-marketplace/manage/management.ts', 'core/maintenance-packages.ts'];

// The entry-bound inspection owns the lock (including its directory and lock
// file) but stages in tmpdir. It may neither activate a release nor commit a
// manifest. Prove this before classifying that single lock as a non-writer.
export function packageWriters(files) {
  decisions(files.get('core/maintenance-packages.ts'), `function packageRoots(home: PackageHome): string[] {
  return [dirname(home.pluginsManifest), dirname(home.installedPlugins)];
}

function ticket(kind: 'package' | 'task', port = 0) {
  const claim = { token: randomUUID(), pid: process.pid, startToken: ownProcessStartToken(), port, kind };
  return {
    acquire({ db, schema }: Gate) {
      db.prepare(\`INSERT INTO \${schema}.tickets VALUES(?,?)\`).run(claim.token, JSON.stringify(claim));
    },
    release({ db, schema }: Gate) {
      if (!db.prepare(\`DELETE FROM \${schema}.tickets WHERE token=?\`).run(claim.token).changes) throw new Error('Lost maintenance ticket');
    },
  };
}

/** A shared permit, not the CLI writer mutex. A cockpit and its child each hold one. */
function beginPackageActivity(home: PackageHome): Permit {
  const roots = [...new Set(packageRoots(home))];
  const activity = ticket('package');
  transaction(roots, gates => {
    for (const gate of gates) {
      if (gate.attempt) throw new Error('Maintenance in progress. Try again after the restart.');
      activity.acquire(gate);
    }
  });
  return { release: () => transaction(roots, gates => gates.forEach(activity.release)) };
}

function restoreWithPackagePermit<T>(home: Home, file: string, restore: () => T): T {
  const permit = file === 'plugins.json' ? beginPackageActivity(home) : undefined;
  try { return restore(); } finally { permit?.release(); }
}
`);
  const manage = files.get('plugin-marketplace/manage/management.ts');
  linked(manage, '../../core/maintenance-packages.ts', 'beginPackageActivity');
  const management = parseSource('policy.ts', `class PluginManagement {
  start(request: PluginOperationRequest, view: View): StartAnswer {
    const command = this.admit(request);
    if (typeof command === 'string') return { ok: false, error: command };
    let activity;
    try { activity = beginPackageActivity(this.options.home); }
    catch { return { ok: false, error: 'Package activity unavailable. Check maintenance and the Squawk home.' }; }
    const operation = { state: 'running', id: randomUUID(), request, startedAt: new Date().toISOString() } as const;
    this.operation = operation;
    this.ended = this.finish(operation, command).finally(activity.release).catch(() => {
      console.warn('[hsq] Cannot release package activity. Maintenance remains blocked.');
    });
    return { ok: true, operation: operationAnswer(operation, view) };
  }


  private async finish(operation: Extract<StoredOperation, { state: 'running' }>, command: PluginOperationRequest): Promise<void> {
    const end = await this.outcome(command).catch(() => ({ state: 'failed' as const, failure: { code: 'failed' as const } }));
    this.operation = this.stopping.signal.aborted ? null : { ...operation, ...end, endedAt: new Date().toISOString() };
  }

  private async outcome(request: PluginOperationRequest) {
    const outcome = readOutcome(request, await this.run(commandArguments(request), commandTimeout(request), this.stopping.signal));
    if (!outcome.ok) return { state: 'failed' as const, failure: outcome.failure };
    const { result } = outcome;
    return { state: 'succeeded' as const, result: result.kind === 'review' ? { ...result, proof: await this.proof.check(result.inspection) } : result };
  }

}`);
  for (const [id, fn] of management.functions) {
    if (!same(manage.functions.get(id), fn)) throw new Error(`package management: ${id} changed`);
  }
  linked(files.get('plugin/installer.ts'), '../core/maintenance-packages.ts', 'beginPackageActivity');
  const inspect = files.get('plugin/inspection.ts');
  linked(inspect, './installer.ts', 'withPluginsLock checkedEntry readManifestForMutation buildCandidate assertSamePackage reviewedPackage compareRelease assertSplitHome');
  linked(inspect, './sources.ts', 'requestForSource runCommand');
  linked(inspect, 'node:fs', 'mkdtempSync realpathSync rmSync');
  linked(inspect, 'node:os', 'tmpdir');
  linked(inspect, 'node:path', 'join');
  decisions(inspect, inspection);
  decisions(files.get('plugin/sources.ts'), staging);
  const install = files.get('plugin/installer.ts');
  linked(install, '../home/store.ts', 'HomeStore');
  linked(install, './sources.ts', 'stagePluginSource');
  decisions(install, installer);
  const args = files.get('plugin-marketplace/manage/command.ts');
  decisions(args, command);
  if (!matches(args.bindings.get('accepted'), `digest => ['--yes', '--expect-digest', digest]`) ||
      !matches(args.bindings.get('expected'), `revision => revision === undefined ? [] : ['--expect-entry', revision]`)) {
    throw new Error('package policy: missing entry binding');
  }
  const verbs = files.get('plugin/cli.ts');
  decisions(verbs, cli);
  return inspect.calls.find(({owner, node}) => owner === 'inspectUpdate' && matches(node, 'withPluginsLock(context, inspect)')).node;
}
