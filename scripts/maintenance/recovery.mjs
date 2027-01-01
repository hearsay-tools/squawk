import { matches, name, parseSource, property, same } from './source.mjs';

// A dynamic backup file can be plugins.json. The two store calls are outside
// the installer lock. Their CLI restrictions are not maintenance gates.
// Compare complete decisions, not a predicate and its last statement: a return
// before an otherwise valid throw, or an async guard, would change eligibility.
const policies = {
  'core/product-env.ts': `
    function inTaskContext(env = process.env) { return hasNonEmptyProductEnv('TASK_ID', env); }
    function hasNonEmptyProductEnv(suffix, env = process.env) { return Boolean(productEnv(suffix, env)?.trim()); }
    function productEnv(suffix, env = process.env, caseInsensitive = false) {
      const name = \`HSQ_\${suffix}\`;
      if (!caseInsensitive || env[name] !== undefined) return env[name];
      return Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
    }`,
  'home/backup-args.ts': `
    function isBackupFile(value) { return homeFileSchema.safeParse(value).success; }
    function restoreRequest({ values, positionals }) {
      const [command, file] = positionals;
      if (values.help || command !== 'restore' || positionals.length !== 2 || file === undefined || !isBackupFile(file)) return undefined;
      return { file, at: values.at };
    }`,
  'workspace/backup-cli.ts': `
    function resolveLegacyCommand(command, file, validArgs, home) {
      if (command !== 'import' && command !== 'ignore') return false;
      if (!file || !validArgs) throw new Error(BACKUP_HELP);
      resolveLegacyRecovery(home, file, undefined, command);
      console.log(\`Resolved legacy home change for \${file} with \${command}.\`);
      return true;
    }
    function checkPluginRecovery(file, action, env) {
      if (file !== 'plugins.json') return;
      if (action === 'accept') throw new Error('Cannot accept outside changes to plugins.json. Restore the previous version instead.');
      if (action === 'import') {
        const context = inTaskContext(env) ? ' (HSQ_TASK_ID is set)' : '';
        throw new Error(\`Cannot import plugin trust\${context}. Run hsq backup ignore plugins.json on the host to keep the live file.\`);
      }
      if (action === 'restore' && inTaskContext(env)) {
        throw new Error('Cannot restore plugins.json inside a Squawk task (HSQ_TASK_ID is set). Run this command on the host outside a task.');
      }
    }
    async function runBackupCommand(argv, env, home, { contained = false } = {}) {
      try {
        const args = parseBackupArgs(argv);
        const { values, positionals } = args;
        if (values.help) { console.log(BACKUP_HELP); return 0; }
        const [command, file] = positionals;
        if (!isBackupCommand(command)) throw new Error(BACKUP_HELP);
        if (file !== undefined && !isBackupFile(file)) throw new Error('File must be a supported home-relative HomeStore file');
        checkPluginRecovery(file, command, env);
        if (resolveLegacyCommand(command, file, positionals.length === 2 && values.at === undefined, home)) return 0;
        if (command === 'list' && positionals.length <= 2 && values.at === undefined) {
          console.log(JSON.stringify(listBackups(file as BackupFile | undefined, home, { contained }), null, 2));
          return 0;
        }
        const restore = restoreRequest(args);
        if (restore) {
          const time = await restoreBackup(restore.file, restore.at, home);
          console.log(\`Restored \${restore.file} from \${time}. Only the home file was restored.\`);
          return 0;
        }
        throw new Error(BACKUP_HELP);
      } catch (error) { console.error(error instanceof Error ? error.message : String(error)); return 1; }
    }
    async function restoreBackup(file, at, home) {
      if (!isBackupFile(file)) throw new Error(\`Unsupported backup file: \${file}\`);
      const limit = restoreLimit(at);
      if (Number.isNaN(limit)) throw new Error('Invalid --at time; use an ISO UTC time');
      const store = new HomeStore(home);
      if (at === undefined) {
        const recovered = restorePinnedRecovery(file, home);
        if (recovered) return recovered;
      }
      const entry = listBackups(file, home).find(item => Date.parse(item.time) <= limit);
      if (!entry) throw new Error(\`No backup for \${file}\${at ? \` at or before \${at}\` : ''}\`);
      const bytes = readFileSync(entry.path);
      const restored = restoreBytes(file, bytes);
      restoreWithPackagePermit(home, file, () => store.restoreFile(homeFileLocation(home, file).path, restored));
      if (file === 'config.json') refreshSnapshot(store, home);
      return entry.time;
    }
    function restorePinnedRecovery(file, home, detectedAt?: string) {
      if (!isBackupFile(file)) throw new Error(\`Unsupported backup file: \${file}\`);
      const store = new HomeStore(home);
      const recovered = restoreWithPackagePermit(home, file, () => store.restoreRecovery(homeFileLocation(home, file).path, detectedAt));
      if (recovered && file === 'config.json') refreshSnapshot(store, home);
      return recovered;
    }`,
  'home-migration.ts': `
    function runMigrationCommand(argv, env, target?: Home, legacy?: Home) {
      return cli.runMigrationCommand(install, argv, env, target, legacy);
    }`,
  'home/migration-cli.ts': `
    function recoveryAction(file, positionals, dryRun) {
      if (file === undefined) { if (positionals.length) throw new Error(HELP); return; }
      if (!homeFileSchema.safeParse(file).success) throw new Error('File must be a supported home-relative HomeStore file');
      const [action] = positionals;
      if (dryRun || positionals.length !== 1 || (action !== 'restore' && action !== 'accept')) throw new Error(HELP);
      return action;
    }
    async function runMigrationCommand(install, argv, env, target?: Home, legacy?: Home) {
      try {
        const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
          'dry-run': { type: 'boolean' }, 'resolve-legacy': { type: 'string' }, help: { type: 'boolean', short: 'h' },
        } });
        if (values.help) { console.log(HELP); return 0; }
        const file = values['resolve-legacy'];
        const action = recoveryAction(file, positionals, values['dry-run']);
        if (action) checkPluginRecovery(file, action, env);
        target ??= resolveHome({ purpose: 'cli', env, layout: 'split' });
        legacy ??= (await import('./migration-boot.ts')).migrationSource(target, env);
        if (file !== undefined && action) {
          const store = new HomeStore(legacy), path = homeFileLocation(legacy, file).path;
          store.recovery(path);
          if (action === 'restore') restorePinnedRecovery(file, legacy);
          else store.acceptRecovery(path);
          console.log(JSON.stringify({ file, action }, null, 2));
          return 0;
        }
        const { migrateLegacyHome } = await import('./migrate.ts');
        console.log(JSON.stringify(values['dry-run'] ? { dryRun: true, plan: planLegacyMigration(legacy, target) }
          : migrateLegacyHome(install, legacy, target, { env }), null, 2));
        return 0;
      } catch (error) { console.error(\`\${'[hsq] migration failed:'} \${error instanceof Error ? error.message : String(error)}\`); return 1; }
    }`,
  'home/file-location.ts': `
    function homeFileKind(file) {
      homeFileSchema.parse(file);
      return file === 'ui-state.json' || file === 'server.json' || file === 'server.install.lock'
        || file.startsWith('server-instances/') ? 'state' : 'config';
    }
    function homeFileLocation(home, file) {
      const root = home[homeFileKind(file)];
      return { root, path: join(root, file), file };
    }`,
  'home/recovery.ts': `
    async function restoreHomeRecovery(home, file, detectedAt?: string) {
      homeFileSchema.parse(file);
      restorePinnedRecovery(file, home, detectedAt);
    }`,
  'home/legacy-recovery.ts': String.raw`
    function importable(source) {
      const { entry } = source;
      return entry.path !== 'plugins.json' && source.regular && source.bytes !== null && /\.json(?:\.bak)?$/.test(entry.path)
        && entry.target?.path === entry.path && entry.target.kind === homeFileKind(entry.path);
    }`,
  'home/reset-detection.ts': `
    function reconcileRemoval(log, bytes, home) {
      if (log.relativePath !== 'config.json') return;
      const reset = log.reset();
      if (!reset || reset.ambiguous) return;
      const removed = log.removalBase(reset);
      if (!removed) return;
      let lost;
      try { lost = laterLoss(home, reset, bytes, removed); }
      catch { log.retryRecovery = true; return; }
      if (lost === null) log.setRecord('RESET', { ...reset, ambiguous: true });
      else log.resolveRemoval(bytes, lost);
    }`,
  'home/store.ts': `
    function assertRecoveryIncident(flag, detectedAt) {
      if (detectedAt !== undefined && flag.detectedAt !== detectedAt) {
        throw new Error('Recovery incident changed. Refresh and try again.');
      }
    }
    class HomeStore {
      restoreOutsideWrite(path) { this.assertBoundary([path]); this.restoreRecovery(path); }
      inspectRecovery(log, path) {
        const bytes = readBytes(path);
        const outside = log.inspect(bytes);
        if (!outside) reconcileRemoval(log, bytes, this.home);
        return outside;
      }
      restoreRecovery(path, detectedAt?: string) {
        this.assertBoundary([path], true);
        return this.transaction(() => {
          const log = this.journal(path);
          const outside = this.inspectRecovery(log, path);
          const reset = log.reset();
          const flag = outside ?? reset;
          if (!flag) return;
          assertRecoveryIncident(flag, detectedAt);
          this.restoreFile(path, log.recoveryBytes(flag), Boolean(outside && reset));
          return flag.detectedAt;
        }, [path]);
      }
      restoreFile(path, bytes, keepReset = false) {
        const unavailable = this.assertBoundary([path], true).get(path);
        this.transaction(() => {
          const log = this.journal(path);
          log.inspect(readBytes(path));
          backupBeforeWrite(path, bytes, { home: this.home, unavailable, required: this.options.requireBackup });
          log.replace(path, bytes);
          log.clearRecovery(bytes, keepReset);
          homeChanged(this.root);
        }, [path]);
      }
    }`,
};

export const recoveryFiles = [...Object.keys(policies), 'built-in-cli-commands.ts', 'server/home-recovery-routes.ts'];

function uniqueDefinition(source, id, fn) {
  const definitions = source.references.get(id)?.filter(node => {
    const p = source.parentOf.get(node);
    return p.type === 'ClassMethod' && p.key === node || p.type === 'FunctionDeclaration' && p.id === node;
  });
  return definitions?.length === 1 && definitions[0] === (fn?.id ?? fn?.key);
}

// Do not allow another use or replacement outside the matched functions.
// Calls in other files also have to pass the admission site inventory.
function checkRoles(source, checked) {
  for (const id of ['checkPluginRecovery', 'restoreBackup', 'restorePinnedRecovery', 'restoreFile', 'restoreRecovery']) {
    for (const node of source.references.get(id) ?? []) {
      let p = source.parentOf.get(node);
      if (p.type === 'ImportSpecifier') continue;
      while (p && !checked.has(p)) p = source.parentOf.get(p);
      if (!p) throw new Error(`package recovery: unexpected ${id} reference in ${source.file}`);
    }
  }
}

function checkFunctions(source, policy) {
  const checked = new Set();
  for (const [id, expected] of parseSource('policy.ts', policy).functions) {
    const fn = source.functions.get(id);
    const declaration = source.parentOf.get(fn);
    const owner = fn?.type === 'ClassMethod' ? source.parentOf.get(declaration)?.id?.name : declaration?.type;
    if (!uniqueDefinition(source, id, fn) || !['HomeStore', 'Program', 'ExportNamedDeclaration'].includes(owner) || fn.type !== expected.type ||
      fn.async !== expected.async || fn.generator || fn.static || fn.computed ||
      !same(fn.params, expected.params) || !same(fn.body, expected.body)) {
      throw new Error(`package recovery: ${source.file} ${id} changed`);
    }
    checked.add(fn);
  }
  checkRoles(source, checked);
}

function linked(source, from, ...keys) {
  return keys.every(key => {
    const link = source.imports.get(key);
    return link?.from === from && link.imported === key && !link.typeOnly;
  });
}

function callers(files) {
  const commands = files.get('built-in-cli-commands.ts').bindings.get('builtIns');
  const backups = commands?.elements?.filter(entry => property(entry, 'name')?.value === 'backup');
  const backup = files.get('workspace/backup-cli.ts');
  const migration = files.get('home/migration-cli.ts');
  return backups?.length === 1 && backups[0].properties.every(p => p.type === 'ObjectProperty' && !p.computed) &&
    linked(files.get('home/store.ts'), './reset-detection.ts', 'reconcileRemoval') &&
    linked(files.get('home/store.ts'), './version-log.ts', 'readBytes') &&
    linked(backup, '../core/maintenance-packages.ts', 'restoreWithPackagePermit') &&
    linked(backup, './backups.ts', 'restoreRequest', 'isBackupFile', 'restoreLimit') &&
    linked(backup, '../home/legacy-recovery.ts', 'resolveLegacyRecovery') &&
    linked(files.get('server/home-recovery-routes.ts'), '../home/recovery.ts', 'restoreHomeRecovery') &&
    matches(property(backups[0], 'load'), `async home => async (argv, env) => {
      const selected = operatorHelp('backup', argv) ? resolveHome({ purpose: 'cli', env }) : home(env);
      return (await import('./workspace/backup-cli.ts')).runBackupCommand(argv, env, selected);
    }`) && linked(backup, '../core/product-env.ts', 'inTaskContext') && linked(backup, '../home/store.ts', 'HomeStore') &&
    linked(backup, '../home/file-location.ts', 'homeFileLocation') &&
    linked(migration, '../workspace/backup-cli.ts', 'checkPluginRecovery', 'restorePinnedRecovery') &&
    linked(files.get('home/recovery.ts'), '../workspace/backup-cli.ts', 'restorePinnedRecovery');
}

function edge(source, owner, expected) {
  const calls = source.calls.filter(call => call.owner === owner && matches(call.node, expected));
  return calls.length === 1 ? calls[0] : undefined;
}

function httpRestrictions(routes) {
  const restore = edge(routes, 'createHomeRecoveryRoutes', `restoreHomeRecovery(home, c.req.valid('json').file, c.req.valid('json').detectedAt)`);
  const post = restore?.parents.findLast(p => name(p.callee) === 'post');
  const files = post?.callee.object;
  const local = files?.callee?.object;
  const guarded = node => name(node?.callee) === 'use' && node.arguments.length === 2 && node.arguments[0].value === '/home/recovery/*';
  return post?.arguments[0].value === '/home/recovery/restore' && guarded(files) && guarded(local) &&
    post.arguments.length === 3 && matches(post.arguments[1], 'jsonZodValidator(homeRecoveryActionSchema)') &&
    matches(post.arguments[2], `c => respondRecovery(c, snapshot, () => restoreHomeRecovery(home, c.req.valid('json').file, c.req.valid('json').detectedAt))`) &&
    matches(local.arguments[1], `async (c, next) => {
      if (!localHandoff()) return c.json({error: 'Home recovery actions require a local cockpit.'}, 403);
      return next();
    }`) && matches(files.arguments[1], `async (c, next) => {
      const body = await c.req.json().catch(() => undefined);
      if (body && typeof body === 'object' && 'file' in body && typeof body.file === 'string') {
        if (body.file.startsWith('remote-settings/')) return c.json({error: 'Remote settings grants require the host CLI.'}, 403);
        if (body.file.startsWith('mcp-tokens/')) return c.json({error: 'MCP bearer tokens require the host CLI.'}, 403);
        if (body.file === 'plugins.json') return c.json({error: 'Installed plugins require the host CLI.'}, 403);
      }
      return next();
    }`);
}

function legacyExclusion(source) {
  const write = edge(source, 'resolveLegacyRecovery', 'store.writeJson(path, merged)');
  const branch = write?.parents.findLast(p => p.type === 'IfStatement');
  const guard = branch?.consequent.body?.[0];
  return matches(branch?.test, `action === 'import'`) && write.parents.includes(branch.consequent) &&
    matches(guard?.test, '!importable(source)') && guard.consequent.type === 'ThrowStatement' && !guard.alternate;
}

export function recoveryDispatch(files) {
  for (const file of recoveryFiles) {
    const source = files.get(file);
    if (!source) throw new Error(`missing recovery input: ${file}`);
    if (policies[file]) checkFunctions(source, policies[file]);
  }
  if (!callers(files) || !httpRestrictions(files.get('server/home-recovery-routes.ts')) ||
    !legacyExclusion(files.get('home/legacy-recovery.ts'))) throw new Error('package recovery caller or restrictions changed');
}
