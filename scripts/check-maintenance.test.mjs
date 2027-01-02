import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { check } from './check-maintenance.mjs';
import { reconcile } from './maintenance/baseline.mjs';
import { parseSource } from './maintenance/source.mjs';
import { checkRoutes, gatewayPolicy, hostPolicy, packagePolicy, registrations, routePolicy } from './maintenance/routes.mjs';
import { connectedReads } from './maintenance/gateway.mjs';
import { checkMounts, describe, registersRoute } from './maintenance/plugins.mjs';
import { directPackages, packageWriters, writerFiles } from './maintenance/packages.mjs';
import { sites } from './maintenance/sites.mjs';
import { recoveryDispatch } from './maintenance/recovery.mjs';
import { admissionSites, reviewSites } from './maintenance/admission.mjs';
import { coverage, requiredCases } from './maintenance/coverage.mjs';
import { declared } from './maintenance/cases.mjs';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const production = file => read(`packages/cezar/src/${file}`);
const source = (text, file = 'fixture.ts') => parseSource(file, text);

test('requires exactly one scope, reads fresh inputs and fails on unreadable or ambiguous input', () => {
  for (const argv of [[], ['--scope', 'other'], ['routes'], ['--scope', 'routes', '--scope', 'coverage']]) {
    assert.throws(() => check(argv), /scope/);
  }
  assert.throws(() => check(['--scope', 'coverage'], '/missing/checkout'), /ENOENT/);
  assert.throws(() => source('app.post('), /fixture.ts/);
  const args = ['--scope', 'coverage'];
  assert.match(check(args), /5C/);
  assert.throws(() => check(args, '/missing/checkout'), /ENOENT/);
});

test('a named route needs both middleware in front of its handler, not decoys', () => {
  const routes = chain => registrations(source(`const app = new Hono();
    // requireSettingsAdmin, requireChannel
    app.post('/updates', ${chain});`));
  const policy = { 'POST /updates': ['requireSettingsAdmin', 'requireChannel'] };
  assert.deepEqual(checkRoutes(routes('requireSettingsAdmin, requireChannel, apply'), policy), []);
  assert.match(checkRoutes(routes('requireChannel, apply'), policy).join(), /requireSettingsAdmin/);
  assert.match(checkRoutes(routes('requireSettingsAdmin, apply, requireChannel'), policy).join(), /requireChannel/);
  assert.match(checkRoutes(routes('requireSettingsAdmin, requireChannel, apply'), {}).join(), /unreviewed/);
  assert.throws(() => registrations(source('const app = new Hono(); app.post(unknown, apply)')), /path/);
});

test('a mounted router alias cannot hide a new entry behind a path variable', () => {
  const file = 'server/workspace-routes.ts';
  const inspect = text => {
    const parsed = source(text, file);
    return routePolicy(parsed, registrations(parsed));
  };
  const text = production(file);
  assert.deepEqual(inspect(text), []);
  const extra = `function more(app) { const endpoint = '/extra'; const mounted = app; const alias = mounted;`;
  for (const call of ['alias.post(endpoint, apply)', 'const post = alias.post.bind(alias); post(endpoint, apply)']) {
    assert.match(inspect(`${text}\n${extra} ${call}; }`).join(), /unreviewed/);
  }
});

test('task conversation reads keep their reviewed place, method and router', () => {
  const file = 'server/task-actor-routes.ts';
  const inspect = text => {
    const parsed = source(text, file);
    return routePolicy(parsed, registrations(parsed)).join();
  };
  const text = production(file);
  assert.equal(inspect(text), '');
  const read = ".get('/runs/:id/conversation',";
  const search = ".get('/runs/:id/conversation/search',";
  for (const [from, to] of [
    [read, ".post('/runs/:id/conversation',"],
    [search, ".get('/runs/:id/conversation/all',"],
    [search, `.get('/runs/:id/conversation/extra', apply)${search}`],
    [read, `${search.slice(0, -1)}, apply)${read}`],
  ]) {
    assert.equal(text.split(from).length, 2, from);
    assert.match(inspect(text.replace(from, () => to)), /createTaskActorReadRoutes: unreviewed route or mount order/);
  }
});

test('Hosts retry checks admin before entry and again on the same saved connection', () => {
  const file = 'features/hosts/routes.ts';
  const text = production(file);
  function inspect(code) {
    const parsed = source(code, file);
    const entries = registrations(parsed);
    return [...routePolicy(parsed, entries), ...hostPolicy(parsed, entries)];
  }
  assert.deepEqual(inspect(text), []);
  assert.match(inspect(text.replace("'/hosts/:id/retry', requireSettingsAdmin,", "'/hosts/:id/retry',")).join(), /missing requireSettingsAdmin/);
  assert.match(inspect(text.replace('if (!current || hostEntryFingerprint', 'if (!current && hostEntryFingerprint')).join(), /recheck/);
  assert.match(inspect(text.replace('const runtime = await supervisorManager.ensureConnected', 'selectChannel(c); const runtime = await supervisorManager.ensureConnected')).join(), /unreviewed channel/);
  assert.match(inspect(`${text}\nnew Hono().post('/hosts/:id/update', requireSettingsAdmin, apply);`).join(), /unreviewed/);
});

test('operations need a real admin guard on the mounted package paths', () => {
  const server = source(production('server/server.ts'));
  const text = production('server/plugin-marketplace-routes.ts');
  assert.deepEqual(packagePolicy(server, source(text)), []);
  for (const broken of [text.replace('settingsAdmin() ? next()', 'true ? next()'),
    text.replace('for (const path of OPERATION_PATHS)', 'if (false) for (const path of OPERATION_PATHS)')]) {
    assert.match(packagePolicy(server, source(broken)).join(), /settingsAdmin/);
  }
});

function packageFixtures(inputs, checkPolicy, changes) {
  const files = new Map(inputs.map(file => [file, source(production(file), file)]));
  checkPolicy(files);
  for (const [file, before, after] of changes) {
    const text = production(file);
    const changed = text.replace(before, after);
    assert.notEqual(changed, text, before);
    const fixture = new Map(files).set(file, source(changed, file));
    assert.throws(() => checkPolicy(fixture), /package policy/, before);
  }
}

test('direct package routes bind grants and the verified process on both sides of dispatch', () => {
  const main = 'features/hosts/package-routes.ts';
  const tunnel = 'features/hosts/admission.ts';
  const target = 'server/plugin-marketplace-routes.ts';
  const parsed = source(production(main), main);
  assert.deepEqual(routePolicy(parsed, registrations(parsed)), []);
  for (const suffix of ['installed', 'marketplace', 'operations/current', 'operations']) {
    const path = '${ROOT}/' + suffix + '`';
    const changed = source(production(main).replace(path, '${ROOT}/other`'), main);
    assert.match(routePolicy(changed, registrations(changed)).join(), /unreviewed/);
  }
  packageFixtures([main, tunnel, target], directPackages, [
    [main, '!deps.capabilities().settingsAdmin', 'false'],
    [main, 'hostRevision(host) !== binding.revision', 'false'],
    [main, 'live.connectionId !== binding.connectionId', 'false'],
    [main, 'live.remoteInstallId !== host.installId', 'false'],
    [main, 'if (!sameConnection(first, check()))', 'if (false)'],
    [main, '!proof?.target.settingsAdmin', 'false'],
    [main, '/api/v1/plugins/', '/api/v1/hosts/'],
    [main, "redirect: 'error'", "redirect: 'follow'"],
    [main, "path: 'operations/current', binding: c.req.valid('query')", "path: 'operations', binding: c.req.valid('query')"],
    [tunnel, 'trackedFingerprint !== hostEntryFingerprint(entry)', 'false'],
    [target, 'live.installId === parsed.data.installId', 'true'],
    [target, 'before.value !== proof(c)?.value', 'false'],
    [target, 'live.generation !== body.generation', 'false'],
    [target, 'if (!settingsAdmin())', 'if (false)'],
  ]);
});

test('entry-bound inspection can use the writer lock only for a temporary review, never activation', () => {
  const [cli, installer, inspect, staging, command] = writerFiles;
  const lock = 'withPluginsLock(context, inspect)';
  assert.deepEqual(reviewFile('package', inspect, production(inspect)).missing, [`package:${inspect}:inspectUpdate:withPluginsLock`]);
  packageFixtures(writerFiles, packageWriters, [
    [command, "'inspect', '--update'", "'update', '--update'"],
    [command, "'--expect-digest', digest", "'--expect-digest', other"],
    [command, '...expected(request.expectEntry)', '...[]'],
    [cli, 'inspectUpdate(args.target!, context, args.expectEntry)', 'inspectUpdate(args.target!, context)'],
    [cli, 'removePlugin(args.target!, context, args.expectEntry)', 'removePlugin(args.target!, context)'],
    [inspect, lock, 'withPluginsLock(context, mutate)'],
    [inspect, '() => inspectInstalled', '() => replaceInstalled'],
    [inspect, 'const previous = installed();', 'commitManifest(context.home, mutate); const previous = installed();'],
    [inspect, 'buildCandidate({ ...context, run }, request, stage)', 'buildCandidate(context, request, context.home.installedPlugins)'],
    [inspect, 'join(tmpdir(),', 'join(context.home.data,'],
    [inspect, 'rmSync(stage,', 'rmSync(context.home.installedPlugins,'],
    [inspect, "from './installer.ts'", "from './other.ts'"],
    [staging, "join(stage, 'package')", "join(options.store, 'package')"],
    [installer, 'return { stage, root, manifest, source, digest };', 'activateRelease(); return { stage, root, manifest, source, digest };'],
    [installer, 'const state = inspectInstalledRelease', 'prunePluginReleases(home); const state = inspectInstalledRelease'],
    [installer, 'store.transaction(() =>', 'other.transaction(() =>'],
    [installer, 'change(readManifestForMutation(home))', 'change(previous)'],
    [installer, '}, [home.pluginsManifest]);', '}, []);'],
    [installer, "'remove', pluginEntryRevision(previous)", "'remove', undefined"],
    [installer, "'update', options.expectEntry", "'update', undefined"],
  ]);
});

test('plugin mounts pair each scope and method branch with the exact receiving router', () => {
  const server = source(production('server/server.ts'));
  const text = production('server/plugin-http-routes.ts');
  const inspect = code => checkMounts(server, source(code));
  inspect(text);
  for (const changed of [
    text.replace(/input\.(v1|workspaceV1)\.route\(/g, (_, key) => `input.${key === 'v1' ? 'workspaceV1' : 'v1'}.route(`),
    text.replace('input.routed.all(route.path, handler)', 'input.routed.on(route.method, route.path, handler)')
      .replace('else input.routed.on(route.method, route.path, handler)', 'else input.routed.all(route.path, handler)'),
    text.replace('input.routed.on(', 'input.workspaceV1.on('),
    text.replace('input.routed.all(', 'input.v1.all('),
  ]) assert.throws(() => inspect(changed), /plugin dispatch/);
});

test('gateway registration resolves the imported factory, including method, path and handler', () => {
  const file = 'features/hosts/gateway-routes.ts';
  const text = production(file);
  const caller = source(production('features/hosts/index.ts'), 'features/hosts/index.ts');
  const entry = caller.calls.find(({ node }) => registersRoute(caller, node) && node.arguments[0].name === 'hostGatewayHttpRoute');
  const inspect = code => describe(new Map([[file, source(code, file)]]), caller, entry.node);
  assert.match(inspect(text), /hosts-gateway ALL \/api\/v1\/hosts\/:hostId\/api\/v1\/\* handleHostGatewayRequest/);
  assert.notEqual(inspect(text.replace("'ALL'", "'GET'")), inspect(text));
  assert.throws(() => inspect(text.replace('return handleHostGatewayRequest', 'return forwardOverLoopback')), /gateway handler/);
});

test('gateway rules reject both weakened predicates and a new early forward even with the normal dispatch intact', () => {
  const file = 'features/hosts/gateway.ts';
  const text = production(file);
  const inspect = code => gatewayPolicy(source(code, file));
  assert.deepEqual(inspect(text), []);
  for (const code of [
    text.replace("method: 'GET',", "method: 'POST',"),
    text.replace('if (isPluginRoutePath(', 'if (false && isPluginRoutePath('),
    text.replace("normalizedDecoded[1] !== 'api'", 'false'),
    text.replace('packages(?:', 'other(?:'),
    text.replace('return /^plugins', 'return /^other'),
    text.replace('if (isCockpitAssetPath', 'if (request.method === "POST") return forwardOverLoopback(request, 42, target.upstreamPath, {}); if (isCockpitAssetPath'),
  ]) assert.match(inspect(code).join(), /gateway/);
});

test('only the two connected read adapters can use the GET helper, with three reviewed targets', () => {
  const inspect = (name, change = code => code) => {
    const file = `features/hosts/${name}.ts`;
    return connectedReads(source(change(production(file)), file));
  };
  for (const name of ['runs-index', 'runs-search', 'routes']) assert.deepEqual(inspect(name), []);
  assert.match(inspect('runs-index', code => code.replace("'/api/v1/workspace/runs-index'", "'/api/v1/plugins'")).join(), /gateway/);
  assert.match(inspect('runs-search', code => code.replaceAll('/api/v1/workspace/runs-search?', '/api/v1/plugins?')).join(), /gateway/);
  assert.match(inspect('runs-search', code => code.replace('const settled =', `fetchHost(1, '/api/v1/plugins'); const settled =`)).join(), /gateway/);
  for (const extra of ['forwardToConnectedHost(123, path)', 'const f = forwardToConnectedHost; f(123, path)',
    'import { forwardToConnectedHost as read } from "./gateway.ts"; read(123, path)']) {
    assert.match(inspect('routes', code => `${code}\n${extra}`).join(), /gateway/);
  }
});

test('connected reads reject every additional fetcher role and any change between admission and dispatch', () => {
  function reject(adapter, variants) {
    const file = `features/hosts/runs-${adapter}.ts`;
    const text = production(file);
    for (const [before, after] of variants) {
      const changed = text.replace(before, after);
      assert.ok(changed !== text, before);
      assert.match(connectedReads(source(changed, file)).join(), /gateway/, after);
    }
  }
  const dispatch = 'const res = await this.opts.fetchHost';
  reject('index', [
    ...['this.opts.fetchHost.call(this.opts, admittedPort, path, {})', 'this.opts.fetchHost.apply(this.opts, args)',
      'register(this.opts.fetchHost)', 'const fetch = this.opts["fetchHost"]', 'const alias = this.opts; alias[key]()',
      'this.opts = other', 'admittedPort = 123'].map(extra => [dispatch, `${extra}; ${dispatch}`]),
    ['if (admittedPort === undefined) return;', 'if (false) return;'],
    ['if (admittedPort === undefined) return undefined;', 'if (admittedPort !== undefined) return undefined;'],
    ['checked.localPort !== expectedPort', 'false'], ['if (verified.ok)', 'if (true)'],
    ['this.checkAdmissionForRequest(tracked, reader.localPort)', 'reader.localPort'],
    ['options.fetchHost ?? forwardToConnectedHost', 'forwardToConnectedHost'],
    ['this.home = home;', 'this.verifyAdmissionOrDrop = other; this.home = home;'],
  ]);
  const fetch = 'const res = await deps.fetchHost';
  reject('search', [
    ...['upstreamPath = "/api/v1/plugins/installed"', 'tunnelPort = 42', 'deps.fetchHost.apply(deps, args)',
      'const copy = deps.fetchHost', 'deps = other', 'const unknown = deps[key]'].map(extra => [fetch, `${extra}; ${fetch}`]),
    ['if (!admitted.ok)', 'if (admitted.ok)'], ['tunnelPort = admitted.localPort', 'tunnelPort = entry.port'],
    ['resolveConnectedHostTunnel(entry, deps.supervisorManager)', 'cached(entry)'],
    ['searchSingleHost(entry, upstreamPath,', 'searchSingleHost(entry, other,'],
    ['upstreamPath: string,\n  deps:', 'path: string,\n  deps:'],
    ['const settled =', 'use(searchSingleHost); const settled ='],
    ['const admitted =', 'const resolveConnectedHostTunnel = other; const admitted ='],
    ['const settled =', 'const settled = await other(); const unused ='],
  ]);
});

test('task and writer sites are independent and count extra calls in a known file', () => {
  const sites = code => admissionSites(source(`function startRun() { ${code} }`, 'workflows/run/run-control.ts'));
  const start = 'this.context.store.createRun(input);';
  const write = 'new HomeStore(home).writeJson(home.pluginsManifest, next);';
  assert.deepEqual(sites(`// ${start}\n const text = '${write}';`), []);
  assert.equal(sites(start + start).length, 2);
  assert.match(sites('manager["startRun"]()').join(), /task.*startRun/);
  assert.match(sites(`const method = 'startRun'; manager[method]()`).join(), /task.*method/);
  assert.match(sites(write).join(), /package.*writeJson/);
  assert.match(sites('commitManifest(home, change)').join(), /package.*commitManifest/);
});

function reviewFile(kind, file, text) {
  const key = `${kind}:${file}`;
  return reviewSites([source(text, file)], { [key]: sites[key] });
}

test('an extra task start fails even in the reviewed startRun function', () => {
  const file = 'workflows/run/run-control.ts';
  const text = production(file);
  const inspect = code => reviewFile('task', file, code);
  assert.ok(inspect(text).missing.some(id => id.endsWith('startRun:this.context.store.createRun')));
  const start = 'const run = this.context.store.createRun';
  assert.throws(() => inspect(text.replace(start, `this.context.store.createRun(input); ${start}`)), /unreviewed admission site: task/);
  assert.throws(() => inspect(`${text}\nconst { startRun: begin } = manager; begin(input);`), /unreviewed admission site: task/);
});

test('aliases of starts, writers and manifest destinations remain visible to the admission comparison', () => {
  const task = 'workflows/run/run-control.ts';
  const writer = 'plugin/installer.ts';
  for (const call of ['const begin = manager.startRun.bind(manager); begin(input)',
    'const {startRun: start} = manager; const invoke = start.bind(manager); invoke(input)',
    'const begin = manager.startRun; const again = begin; again(input)']) {
    assert.throws(() => reviewFile('task', task, `${production(task)}\nfunction extra(){ ${call} }`), /unreviewed admission site: task/);
  }
  for (const call of ['const {pluginsManifest: dest} = home; writeFileSync(dest, data)',
    'const {installedPlugins: dir} = home; const target = join(dir, id); rmSync(target)',
    'const save = writeFileSync.bind(null, home.pluginsManifest); save(data)',
    'const save = store.writeJson.bind(store); save(home.pluginsManifest, next)',
    'const install = installer.installPlugin.bind(installer); install(input)']) {
    assert.throws(() => reviewFile('package', writer, `${production(writer)}\nfunction extra(){ ${call} }`), /unreviewed admission site: package/);
  }
});

test('a second manifest write and an out-of-lock activation each fail independently', () => {
  const file = 'plugin/installer.ts';
  const text = production(file);
  const inspect = code => reviewFile('package', file, code);
  assert.equal(inspect(text).missing.length, 3);
  const write = 'store.writeJson(home.pluginsManifest, next);';
  for (const broken of [text.replace(write, write + write), `${text}\nactivateRelease(context, id, candidate);`,
    `${text}\nconst path = home.pluginsManifest; writeFileSync(path, data);`,
    text.replace('return withPluginsLock(context, async () => {', 'return asyncRun(context, async () => {')]) {
    assert.throws(() => inspect(broken), /unreviewed admission site: package/);
  }
});

test('backup rotation and pinned recovery each expose a distinct unguarded package writer', () => {
  const file = 'workspace/backup-cli.ts';
  const code = production(file);
  assert.deepEqual(reviewFile('package', file, code).missing, [
    `package:${file}:restoreBackup:store.restoreFile`, `package:${file}:restorePinnedRecovery:store.restoreRecovery`,
  ]);
  for (const extra of ['store.restoreFile(homeFileLocation(home, file).path, bytes)',
    'const recover = store.restoreRecovery.bind(store); recover(path)', 'store.restoreOutsideWrite(path)',
    'const {path: dest} = homeFileLocation(home, file); writeFileSync(dest, data)']) {
    assert.throws(() => reviewFile('package', file, `${code}\nfunction extra(){ ${extra} }`), /unreviewed admission site: package/);
  }
});

test('restore dispatch distinguishes host CLI, task, legacy home, HTTP and the underlying store', () => {
  const inputs = ['workspace/backup-cli.ts', 'home/migration-cli.ts', 'home/recovery.ts', 'home/store.ts',
    'server/home-recovery-routes.ts', 'home/legacy-recovery.ts', 'home/backup-args.ts', 'core/product-env.ts',
    'built-in-cli-commands.ts', 'home-migration.ts', 'home/file-location.ts', 'home/reset-detection.ts'];
  const files = new Map(inputs.map(file => [file, source(production(file), file)]));
  recoveryDispatch(files);
  assert.throws(() => recoveryDispatch(new Map()), /recovery/);
  for (const [file, before, after] of [
    [inputs[0], "throw new Error('Cannot restore", "return; throw new Error('Cannot restore"],
    [inputs[0], 'const context = inTaskContext', 'if (true) return; const context = inTaskContext'],
    [inputs[0], 'function checkPluginRecovery', 'async function checkPluginRecovery'],
    [inputs[0], 'const warnedSnapshots', 'checkPluginRecovery = () => {}; const warnedSnapshots'],
    [inputs[0], 'if (at === undefined)', 'if (true)'],
    [inputs[0], 'if (recovered) return recovered;', 'if (false) return recovered;'],
    [inputs[0], 'if (!entry) throw', 'if (false) throw'],
    [inputs[0], 'const store = new HomeStore(home)', 'const store = new HomeStore(other)'],
    [inputs[0], 'const restore = restoreRequest(args)', 'const restore = restoreRequest(other)'],
    [inputs[0], "action === 'restore' && inTaskContext(env)", 'false'],
    [inputs[0], 'checkPluginRecovery(file, command, env);', 'if (false) checkPluginRecovery(file, command, env);'],
    [inputs[0], 'store.restoreFile(homeFileLocation(home, file).path', 'store.restoreFile(other.path'],
    [inputs[0], 'store.restoreRecovery(homeFileLocation(home, file).path', 'store.restoreRecovery(other.path'],
    [inputs[1], 'restorePinnedRecovery(file, legacy)', 'restorePinnedRecovery(file, target)'],
    [inputs[1], 'if (action) checkPluginRecovery', 'if (false) checkPluginRecovery'],
    [inputs[2], 'restorePinnedRecovery(file, home, detectedAt)', 'restorePinnedRecovery(file, home)'],
    [inputs[3], 'this.inspectRecovery(log, path)', 'this.inspectRecovery(log, other)'],
    [inputs[3], 'if (!outside) reconcileRemoval', 'if (outside) reconcileRemoval'],
    [inputs[3], "from './reset-detection.ts'", "from './other.ts'"],
    [inputs[3], "from './version-log.ts'", "from './other.ts'"],
    [inputs[11], "if (log.relativePath !== 'config.json') return;", ''],
    [inputs[11], 'if (lost === null)', 'if (false)'],
    [inputs[3], 'this.restoreFile(path,', 'this.restoreFile(other,'],
    [inputs[3], 'log.replace(path, bytes);\n      log.clearRecovery', 'log.replace(other, bytes);\n      log.clearRecovery'],
    [inputs[4], "body.file === 'plugins.json'", 'false'],
    [inputs[4], 'if (!localHandoff())', 'if (false)'],
    [inputs[5], "entry.path !== 'plugins.json'", 'true'],
    [inputs[5], 'function importable', 'async function importable'],
    [inputs[3], 'restoreOutsideWrite(path: string)', 'restoreOutsideWrite(path: string) {} restoreOutsideWrite(path: string)'],
    [inputs[1], "from '../workspace/backup-cli.ts'", "from './other.ts'"],
    [inputs[3], 'if (!flag) return;', 'if (false) return;'],
    [inputs[3], 'assertRecoveryIncident(flag, detectedAt);', 'if (false) assertRecoveryIncident(flag, detectedAt);'],
    [inputs[1], 'if (dryRun ||', 'if (false && dryRun ||'],
    [inputs[6], "command !== 'restore'", 'false'],
    [inputs[7], "hasNonEmptyProductEnv('TASK_ID', env)", 'false'],
    [inputs[8], 'runBackupCommand(argv, env, selected)', 'runBackupCommand(argv, {}, selected)'],
    [inputs[9], 'install, argv, env, target, legacy', 'install, argv, {}, target, legacy'],
    [inputs[10], 'join(root, file)', 'join(other, file)'],
  ]) {
    const changed = source(production(file).replace(before, after), file);
    assert.throws(() => recoveryDispatch(new Map(files).set(file, changed)), /recovery/, before);
  }
});

const spec = read('.ai/specs/2027-01-01-cockpit-maintenance.md');
const id = 'linux/service/hosted/update/dev';
test('the declared matrix includes each applicable case and names unsupported pairings', () => {
  const required = requiredCases(spec);
  assert.ok(required.has(id));
  assert.ok(required.has('windows/managed/ssh/restart/nightly'));
  assert.ok(!required.has('linux/managed/direct/restart/stable'));
  assert.deepEqual(new Set(declared), required);
  assert.throws(() => requiredCases(spec.replace('terminal/service/managed', 'terminal/service/managed/container').replace('Install, update', 'Install')), /evidence/);
  assert.throws(() => requiredCases(spec.replace('| Recovery interrupted again |', '| Unmapped |')), /case/);
  assert.throws(() => coverage(required, declared.filter(item => item !== id), [], read), /omitted.*linux\/service/);
});

test('test declarations and native sign-off cannot stand in for one another', () => {
  const inspect = (records, content) => coverage(new Set([id]), [id], records, file => content[file]);
  const automated = { id, test: 'updates Dev', file: 'scripts/update.test.mjs' };
  const native = { id, signedBy: 'Platform lead', file: 'docs/native.md' };
  const content = {
    [automated.file]: `import { test } from 'node:test'; test('updates Dev', () => { assert.ok(activated); });`,
    [native.file]: `Case: ${id}\nResult: pass\nLog: activation.log\nSigned-off-by: Platform lead`,
  };
  assert.deepEqual(inspect([automated, native], content), []);
  assert.deepEqual(inspect([native], content), [`test:${id}`]);
  assert.deepEqual(inspect([automated], content), [`native:${id}`]);
  for (const text of ["// test('updates Dev', () => {})", content[automated.file].replace('test(', 'test.skip('),
    content[automated.file].replace('test(', 'if (false) test('), content[automated.file].replace('assert.ok', 't.skip(); assert.ok')]) {
    assert.throws(() => inspect([automated], { [automated.file]: text }), /test/);
  }
  const signed = content[native.file];
  for (const record of [signed.split('Signed')[0], signed.replace(id, 'other'), `${signed}\nResult: fail`, `${signed}\n${signed}`]) {
    assert.throws(() => inspect([native], { [native.file]: record }), /native/);
  }
});

test('test evidence accepts the node:test default, but not a namespace, type-only or unsupported default', () => {
  const record = { id, test: 'updates', file: 'scripts/update.test.ts' };
  const inspect = statement => coverage(new Set([id]), [id], [record], () => `${statement}; check('updates', () => { verify(); })`);
  assert.deepEqual(inspect(`import check from 'node:test'`), [`native:${id}`]);
  for (const statement of [`import * as check from 'node:test'`, `import check from 'vitest'`,
    `import type check from 'node:test'`, `import { type test as check } from 'node:test'`]) {
    assert.throws(() => inspect(statement), /invalid test/);
  }
});

test('a test that calls a runtime skip through a member or local alias cannot close a gap', () => {
  const record = { id, test: 'updates', file: 'scripts/update.test.ts' };
  for (const callback of [`t => { t['skip'](); }`, `({ skip }) => { skip(); }`, `({skip: omit}) => { omit(); }`,
    `t => { const { todo: later } = t; later(); }`, `t => { const omit = t.fixme.bind(t); omit(); }`,
    `t => { const fn = t['skip']; fn.call(t); }`, `t => { const key = 'skip'; t[key](); }`]) {
    const readTest = () => `import { test } from 'vitest'; test('updates', ${callback})`;
    assert.throws(() => coverage(new Set([id]), [id], [record], readTest), /invalid test/, callback);
  }
});

for (const scope of ['routes', 'admission', 'coverage']) {
  test(`${scope}: only reviewed future gaps can pass; 5C needs an empty ledger and inventory of missing checks`, () => {
    const gap = { scope, id: 'one', owner: 'Runtime', due: '2A' };
    const run = (step, records = [gap], missing = ['one']) => reconcile(scope, step, missing, [gap], records);
    assert.match(run('1C'), /one.*Runtime.*2A/);
    for (const step of ['2A', '2B', '5C', 'unknown']) assert.throws(() => run(step));
    for (const records of [[], [gap, gap], [null], [{ ...gap, owner: 'Other' }], [{ ...gap, due: '5C' }], [{ ...gap, id: 'other' }]]) {
      assert.throws(() => run('1A', records));
    }
    assert.throws(() => run('1A', [gap], []));
    assert.throws(() => run('1A', [gap], ['one', 'new']));
    assert.match(reconcile(scope, '5C', [], [], []), /0 gaps/);
    assert.throws(() => reconcile(scope, '5C', ['one'], [], []));
  });
}
