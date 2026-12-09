#!/usr/bin/env node
// Automated Squawk cockpit UI audit screenshot capture.
// Builds an isolated e2e cockpit mirror (unless --skip-build), seeds deterministic multi-project
// repos, runs, waits, automations, skills, workflows, and published HTML reports, then captures
// desktop dark, desktop light, and expanded mobile screenshots plus manifest.json.
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ensureTestInstallMarker } from '../../../scripts/test-install-marker.mjs';
import { resolveBrowserLaunch } from '../resolve-browser-launch.mjs';
import { findAgentBrowser, REPO_ROOT, serverEnv, waitUntil } from '../readme-screenshots/capture.mjs';
import { createAuditRepos, seedApiState, seedRunsAndReports } from './fixture.mjs';
import { buildManifest, filterShots, PAGE_GROUPS, SHOTS, VIEWPORTS } from './manifest.mjs';
import { writeMockBins } from './mock-bins.mjs';

const openResources = new Set();

export const USAGE = `Usage: node .ai/scripts/cockpit-audit-screenshots/capture.mjs [options]

Builds an isolated Squawk cockpit, seeds deterministic multi-project fixtures, and captures
desktop dark, desktop light, and expanded mobile UI audit screenshots + manifest.json.

Options:
  --out <dir>            Output directory (default: .ai/qa/cockpit-ui-audit/latest)
  --build-dir <dir>      Isolated e2e build mirror (default: .ai/qa/build/cezar)
  --skip-build           Reuse an existing build mirror without rebuilding
  --viewport <kind>      Filter viewport: desktop | mobile
  --theme <kind>         Filter theme: dark | light
  --group <name>         Filter pageGroup (${PAGE_GROUPS.join(', ')})
  --only <pattern>       Substring filter on shot id, route, or group (repeatable)
  --save-baseline <dir>  Also copy screenshots/ and manifest.json to this baseline directory
  --keep                 Keep the scratch /tmp work directory and print its path
  --help                 Show this help text
`;

/** Parse CLI flags into a normalized options object. Throws on unknown flags or invalid values. */
export function parseOptions(argv, repoRoot = REPO_ROOT) {
  const { values } = parseArgs({
    args: argv,
    options: {
      out: { type: 'string' },
      'build-dir': { type: 'string' },
      'skip-build': { type: 'boolean' },
      viewport: { type: 'string' },
      theme: { type: 'string' },
      group: { type: 'string' },
      only: { type: 'string', multiple: true },
      'save-baseline': { type: 'string' },
      keep: { type: 'boolean' },
      help: { type: 'boolean' },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.viewport && !(values.viewport in VIEWPORTS)) {
    throw new Error(`unknown viewport: ${values.viewport} (expected desktop or mobile)`);
  }
  if (values.theme && values.theme !== 'dark' && values.theme !== 'light') {
    throw new Error(`unknown theme: ${values.theme} (expected dark or light)`);
  }
  if (values.group && !PAGE_GROUPS.includes(values.group)) {
    throw new Error(`unknown group: ${values.group} (expected one of: ${PAGE_GROUPS.join(', ')})`);
  }

  const shots = filterShots(SHOTS, {
    only: values.only ?? [],
    viewport: values.viewport,
    theme: values.theme,
    group: values.group,
  });
  if (!values.help && shots.length === 0) {
    throw new Error('no screenshots matched the provided filters');
  }

  return {
    out: resolve(repoRoot, values.out ?? '.ai/qa/cockpit-ui-audit/latest'),
    buildDir: resolve(repoRoot, values['build-dir'] ?? '.ai/qa/build/cezar'),
    skipBuild: values['skip-build'] === true,
    saveBaseline: values['save-baseline'] ? resolve(repoRoot, values['save-baseline']) : undefined,
    keep: values.keep === true,
    help: values.help === true,
    shots,
  };
}

/** Check whether an isolated e2e build mirror already contains both server and web bundles. */
export function hasBuiltMirror(buildDir) {
  return existsSync(join(buildDir, 'dist/index.js')) && existsSync(join(buildDir, 'web/dist/index.html'));
}

function ensureBuild({ buildDir, skipBuild, repoRoot, log }) {
  if (skipBuild && hasBuiltMirror(buildDir)) {
    log(`reusing build mirror at ${buildDir}`);
    return;
  }
  log(`building isolated e2e cockpit into ${buildDir}`);
  execFileSync('sh', [join(repoRoot, '.ai/scripts/build-e2e.sh'), buildDir], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function currentCommit(repoRoot) {
  try {
    return execFileSync('git', ['-C', repoRoot, 'rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return 'unknown';
  }
}

/** A cockpit server in its own process group, for seeding and capture. `stop` ends the group. */
export class AuditCockpit {
  static async start({ repo, env, logFile, cli }) {
    ensureTestInstallMarker(env.CEZ_HOME);
    const child = spawn(process.execPath, [cli, 'serve', '--repo', repo, '--port', '0', '--no-open'], {
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const cockpit = new AuditCockpit(child);
    // Register before awaiting startup so SIGINT/SIGTERM during boot still stops the process group.
    openResources.add(cockpit);
    let output = '';
    const record = (chunk) => {
      output += chunk;
      writeFileSync(logFile, output);
    };
    child.stdout.setEncoding('utf8').on('data', record);
    child.stderr.setEncoding('utf8').on('data', record);
    try {
      cockpit.url = await waitUntil(
        () => (child.exitCode === null
          ? /cockpit → (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1]
          : Promise.reject(new Error(`the cockpit exited; see ${logFile}`))),
        'the cockpit to listen',
        60_000,
        200,
      );
    } catch (error) {
      await cockpit.stop();
      throw error;
    }
    return cockpit;
  }

  constructor(child) {
    this.child = child;
  }

  async stop() {
    openResources.delete(this);
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = new Promise((done) => this.child.once('exit', done));
    try {
      process.kill(-this.child.pid, 'SIGTERM');
    } catch {
      return;
    }
    if (await Promise.race([exited.then(() => true), sleep(15_000).then(() => false)])) return;
    try {
      process.kill(-this.child.pid, 'SIGKILL');
    } catch {
      return;
    }
    await exited;
  }
}

class AuditBrowser {
  constructor(bin, session) {
    const launch = resolveBrowserLaunch();
    this.bin = bin;
    this.prefix = [
      '--namespace', 'cez-audit',
      ...(launch.launchArgs.length ? ['--args', launch.launchArgs.join(',')] : []),
      '--session', session,
    ];
    this.env = { ...process.env, ...launch.runtimeEnv };
    this.activeViewport = undefined;
    this.activeTheme = undefined;
    openResources.add(this);
  }

  run(...command) {
    let stdout;
    try {
      stdout = execFileSync(this.bin, [...this.prefix, ...command, '--json'], {
        env: this.env,
        encoding: 'utf8',
        timeout: 60_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      stdout = error.stdout ?? '';
    }
    const answer = JSON.parse(stdout || '{"success":false,"error":"no output"}');
    if (!answer.success) throw new Error(`agent-browser ${command[0]}: ${answer.error}`);
    return answer.data;
  }

  evaluate(js) {
    return this.run('eval', js).result;
  }

  async waitFor(js, what, timeoutMs = 45_000) {
    try {
      return await waitUntil(() => this.evaluate(`Boolean(${js})`), what, timeoutMs, 200);
    } catch (error) {
      let snippet = '';
      try {
        const text = String(this.evaluate('document.querySelector("main")?.innerText ?? document.body.innerText ?? ""'));
        snippet = `\n  visible main text: ${JSON.stringify(text.slice(0, 400))}`;
      } catch {
        // Ignore secondary evaluation failure.
      }
      throw new Error(`${error instanceof Error ? error.message : String(error)}${snippet}`);
    }
  }

  async openShot(url, shot) {
    const vp = VIEWPORTS[shot.viewportKey];
    if (this.activeViewport !== shot.viewportKey) {
      this.run('set', 'viewport', String(vp.width), String(vp.height), String(vp.scale));
      this.activeViewport = shot.viewportKey;
    }
    const themeChanged = this.activeTheme !== shot.theme;
    if (themeChanged) {
      this.run('set', 'media', shot.theme);
    }
    this.run('open', url);
    if (themeChanged) {
      this.evaluate(`localStorage.setItem('cez-theme', ${JSON.stringify(shot.theme)})`);
      this.run('open', url);
      this.activeTheme = shot.theme;
    }
    await this.waitFor('document.querySelector("main") && !document.querySelector(\'[data-route="scope-resolving"]\')', `cockpit shell on ${shot.route}`);
  }

  close() {
    openResources.delete(this);
    try {
      this.run('close');
    } catch {
      // Session already closed or never opened.
    }
  }
}

const ROUTE_TEXT_EXPECTATIONS = Object.freeze([
  { match: (route) => route.includes('/github/issues/'), text: 'Rotate refresh tokens' },
  { match: (route) => route.includes('/workflows'), text: 'feature-delivery' },
  { match: (route) => route.endsWith('/reports'), text: 'Refresh Token Grace Window Audit' },
  { match: (route) => route.endsWith('/automations'), text: 'Daily stale-branch digest' },
  { match: (route) => route.endsWith('/skills'), text: 'api-contract-review' },
  { match: (route) => route.includes('/files?path='), text: 'DEFAULT_GRACE_WINDOW_MS' },
  { match: (route) => route.endsWith('/changes') && route.includes('/tasks/'), text: 'token-rotation.ts' },
  { match: (route) => route.endsWith('/commits'), text: 'grace window' },
  { match: (route) => route.endsWith('/tasks/11111111-1111-4111-8111-111111111111/question'), text: 'Fail open with warning', pathSuffix: '/question' },
  { match: (route) => route.endsWith('/tasks/33333333-3333-4333-8333-333333333333/overview'), text: 'Webhook drift', pathSuffix: '/overview' },
  { match: (route) => route.endsWith('/tasks/11111111-1111-4111-8111-111111111111'), text: 'The header formatter and middleware are ready' },
  { match: (route) => route.endsWith('/tasks/22222222-2222-4222-8222-222222222222'), text: 'graceExpiresAtMs' },
  { match: (route) => route.endsWith('/tasks/33333333-3333-4333-8333-333333333333'), text: 'Added drift boundary tests in webhook-handler.test.ts' },
  { match: (route) => route.endsWith('/git/branches'), text: 'feat/oauth-pkce' },
  { match: (route) => route.endsWith('/git/changes'), text: 'release-notes' },
  { match: (route) => route.endsWith('/git/not-landed'), text: 'cez/55555555' },
  { match: (route) => route.endsWith('/settings/prompt-templates'), text: 'Re-run targeted tests' },
]);

/** Return a JS boolean expression confirming route-specific content has finished loading. */
export function readinessExpression(shot) {
  const notLoading = [
    'document.fonts.status === "loaded"',
    '!document.querySelector(\'[data-route="scope-resolving"], [data-slot="files-loading"], [data-slot="prompt-templates-loading"]\')',
    '!/\\bLoading(?:\\s+[a-z][a-z\\s]{0,30})?(?:\\u2026|\\.\\.\\.)/i.test(document.querySelector("main")?.innerText ?? "")',
  ].join(' && ');
  if (shot.route.endsWith('/github')) {
    return shot.viewportKey === 'desktop'
      ? `${notLoading} && Boolean(document.querySelector('[data-slot="gh-row"]'))`
      : `${notLoading} && (Boolean(document.querySelector('[data-slot="gh-row"]')) || (document.querySelector("main")?.innerText ?? "").includes("All open"))`;
  }
  const expected = ROUTE_TEXT_EXPECTATIONS.find((rule) => rule.match(shot.route));
  if (expected) {
    const pathGuard = expected.pathSuffix
      ? ` && window.location.pathname.endsWith(${JSON.stringify(expected.pathSuffix)})`
      : '';
    return `${notLoading}${pathGuard} && (document.querySelector("main")?.innerText ?? "").includes(${JSON.stringify(expected.text)})`;
  }
  return `${notLoading} && (document.querySelector("main")?.innerText ?? "").trim().length > 20`;
}

async function captureAllShots({ browser, cockpit, shots, stagingDir, log }) {
  const screenshotsDir = join(stagingDir, 'screenshots');
  mkdirSync(screenshotsDir, { recursive: true });
  const entries = [];

  for (const shot of shots) {
    log(`capturing ${shot.id} (${shot.viewport}, ${shot.theme})`);
    await browser.openShot(`${cockpit.url}${shot.route}`, shot);
    await browser.waitFor(readinessExpression(shot), `${shot.id} content`);
    await sleep(400);
    browser.evaluate('document.activeElement?.blur?.()');
    const outPath = join(stagingDir, shot.file);
    browser.run('screenshot', outPath);
    const bytes = statSync(outPath).size;
    if (bytes < 1_024) {
      throw new Error(`captured image ${shot.file} looks empty (${bytes} bytes)`);
    }
    entries.push({ ...shot, bytes });
  }
  return entries;
}

function copyOutput({ stagingDir, destDir, manifest }) {
  const destShots = join(destDir, 'screenshots');
  mkdirSync(destShots, { recursive: true });
  for (const entry of manifest.screenshots) {
    copyFileSync(join(stagingDir, entry.file), join(destDir, entry.file));
  }
  writeFileSync(join(destDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

function scratchBase() {
  return process.platform === 'win32' ? tmpdir() : realpathSync('/tmp');
}

async function runCapture(options, { browserBin, work, log }) {
  const home = join(work, 'home');
  const gitConfig = join(work, 'gitconfig');
  const cezHome = join(work, 'cez-home');
  mkdirSync(home, { recursive: true });
  mkdirSync(cezHome, { recursive: true });
  writeFileSync(gitConfig, '', 'utf8');

  const { binDir, claudePath } = writeMockBins(work);
  const env = serverEnv(process.env, {
    home,
    gitConfig,
    extra: {
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      XDG_CONFIG_HOME: join(work, 'xdg-config'),
      XDG_DATA_HOME: join(work, 'xdg-data'),
      XDG_STATE_HOME: join(work, 'xdg-state'),
      XDG_CACHE_HOME: join(work, 'xdg-cache'),
      CEZ_HOME: cezHome,
      CEZ_CLAUDE_BIN: claudePath,
    },
  });

  const cli = join(options.buildDir, 'dist/index.js');
  log('creating deterministic acme-api and acme-web git repositories');
  const repos = createAuditRepos({ root: home, env });

  // Phase A: boot server once to initialize schema, register projects, and seed API-owned state.
  log('booting isolated cockpit for API seeding');
  const initCockpit = await AuditCockpit.start({ repo: repos.acmeApi, env, logFile: join(work, 'init-cockpit.log'), cli });
  try {
    await seedApiState({ cockpit: initCockpit, repos });
  } finally {
    await initCockpit.stop();
  }

  // Phase B: seed runs, waits, transcripts, and published HTML reports via built store/CLI.
  log('seeding runs, waits, transcripts, and published HTML reports');
  await seedRunsAndReports({ buildDir: options.buildDir, repos, work, cli, env });

  // Phase C: boot final server and capture all requested screenshots.
  log('booting isolated cockpit for screenshot capture');
  const cockpit = await AuditCockpit.start({ repo: repos.acmeApi, env, logFile: join(work, 'capture-cockpit.log'), cli });
  let browser;
  const stagingDir = join(work, 'staging');
  try {
    browser = new AuditBrowser(browserBin, `cez-audit-${process.pid}`);
    const entries = await captureAllShots({ browser, cockpit, shots: options.shots, stagingDir, log });
    const manifest = buildManifest({
      generatedAt: new Date().toISOString(),
      commit: currentCommit(REPO_ROOT),
      entries,
    });
    copyOutput({ stagingDir, destDir: options.out, manifest });
    if (options.saveBaseline) {
      copyOutput({ stagingDir, destDir: options.saveBaseline, manifest });
    }
    return manifest;
  } finally {
    browser?.close();
    await cockpit.stop();
  }
}

export async function main(argv = process.argv.slice(2), log = (line) => process.stderr.write(`[cockpit-audit] ${line}\n`)) {
  const options = parseOptions(argv);
  if (options.help) {
    process.stdout.write(USAGE);
    return undefined;
  }
  const browserBin = findAgentBrowser();
  if (!browserBin) {
    throw new Error('agent-browser is not installed: follow ensure-installed in .ai/browsers/agent-browser.md');
  }
  ensureBuild({ buildDir: options.buildDir, skipBuild: options.skipBuild, repoRoot: REPO_ROOT, log });

  const work = mkdtempSync(join(scratchBase(), 'cez-audit-'));
  const cleanupWork = () => {
    if (options.keep) {
      log(`kept scratch dir ${work}`);
      return;
    }
    try {
      rmSync(work, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
    } catch (error) {
      log(`warning: could not remove ${work}: ${error instanceof Error ? error.message : error}`);
    }
  };
  const onSignal = async (signal) => {
    log(`${signal}: stopping`);
    for (const resource of [...openResources]) {
      await (resource.stop?.() ?? resource.close?.());
    }
    cleanupWork();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const manifest = await runCapture(options, { browserBin, work, log });
    log(`captured ${manifest.count} screenshots (${manifest.desktopCount} desktop, ${manifest.mobileCount} mobile) -> ${options.out}`);
    return manifest;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    cleanupWork();
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMain()) {
  main().catch((error) => {
    process.stderr.write(`cockpit-audit-screenshots: ${error instanceof Error ? error.message : error}\n`);
    process.exitCode = process.exitCode || 1;
  });
}
