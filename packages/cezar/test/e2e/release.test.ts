import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);
// This file lives at packages/cezar/test/e2e; the orchestrator it drives is at the REPO root,
// because a release spans every workspace and belongs to none of them.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const script = join(repoRoot, 'scripts', 'release.mjs');

// The orchestrator imports packages/cezar/src/release/stable.ts from source; Node strips
// the types, so the release runs without a build.

/** A miniature of the real workspace: two publishable manifests, in their real
 *  directories, with the same intra-release dependency edges the pipeline has to re-pin. */
async function makeFixture(version = '0.1.5'): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cezar-release-'));
  await writeFile(
    join(root, 'package.json'),
    `${JSON.stringify({ name: 'fake-monorepo', private: true, version: '0.0.0' }, null, 2)}\n`,
  );

  // The contract package joins the stamped set: private, so never published, but versioned in
  // lockstep and depended on by the api-client.
  await mkdir(join(root, 'packages', 'contract'), { recursive: true });
  await writeFile(
    join(root, 'packages', 'contract', 'package.json'),
    `${JSON.stringify({ name: '@scope/fake-contract', version: '0.9.9', private: true, files: ['index.js'] }, null, 2)}\n`,
  );
  await writeFile(join(root, 'packages', 'contract', 'index.js'), 'export {};\n');

  await mkdir(join(root, 'packages', 'api-client'), { recursive: true });
  await writeFile(
    join(root, 'packages', 'api-client', 'package.json'),
    `${JSON.stringify({ name: '@scope/fake-client', version, files: ['index.js'] }, null, 2)}\n`,
  );
  await writeFile(join(root, 'packages', 'api-client', 'index.js'), 'export {};\n');

  await mkdir(join(root, 'packages', 'cezar'), { recursive: true });
  await writeFile(
    join(root, 'packages', 'cezar', 'package.json'),
    `${JSON.stringify(
      {
        name: '@scope/fake-root',
        bin: { hsq: 'index.js' },
        version,
        files: ['index.js'],
        devDependencies: { '@scope/fake-client': `^${version}` },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(join(root, 'packages', 'cezar', 'index.js'), 'export {};\n');

  await mkdir(join(root, 'packages', 'web'), { recursive: true });
  await writeFile(
    join(root, 'packages', 'web', 'package.json'),
    `${JSON.stringify(
      {
        name: '@scope/fake-web',
        version,
        private: true,
        dependencies: { '@scope/fake-client': `^${version}` },
        devDependencies: { '@scope/fake-root': `^${version}` },
      },
      null,
      2,
    )}\n`,
  );

  await mkdir(join(root, 'packages', 'cezar', 'web', 'dist'), { recursive: true });
  await writeFile(join(root, 'packages', 'cezar', 'web', 'dist', 'index.html'), 'cockpit\n');
  await execFile('git', ['init', '-b', 'main'], { cwd: root });
  await execFile('git', ['add', '.'], { cwd: root });
  await execFile('git', ['-c', 'user.name=Release test', '-c', 'user.email=release@example.test', 'commit', '-m', 'source'], { cwd: root });
  return root;
}

const readPkg = async (root: string, ...segments: string[]) =>
  JSON.parse(await readFile(join(root, ...segments, 'package.json'), 'utf8')) as {
    version: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    engines?: Record<string, string>;
  };

function runScript(fixtureRoot: string, args: string[], extraEnv: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    HSQ_RELEASE_ROOT: fixtureRoot,
    GITHUB_OUTPUT: join(fixtureRoot, 'github-output.txt'),
    NODE_AUTH_TOKEN: '',
    GITHUB_ACTIONS: '',
    // Pin these off so a host Actions job with `id-token: write` cannot make
    // the missing-token test see an OIDC path that the fixture never set.
    ACTIONS_ID_TOKEN_REQUEST_URL: '',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: '',
    ...extraEnv,
  };
  return execFile(process.execPath, [script, ...args], { env, maxBuffer: 10 * 1024 * 1024 });
}

async function writeNpmStub(root: string): Promise<{ stub: string; log: string }> {
  const stub = join(root, 'npm-cli.js');
  const log = join(root, 'npm-stub.log');
  await writeFile(
    stub,
    `const { appendFileSync } = require('node:fs');
appendFileSync(process.env.NPM_STUB_LOG, \`\${process.argv.slice(2).join(' ')}\\n\`);
`,
  );
  return { stub, log };
}

test('a patch bump stamps every manifest, keeps the caret ranges, and emits the version', { timeout: 120_000 }, async () => {
  const root = await makeFixture('0.1.5');
  try {
    await writeFile(join(root, 'github-output.txt'), '');
    const { stdout } = await runScript(root, ['patch', '--dry-run']);
    assert.match(stdout, /dist-tag latest/);
    // This checkout predates the Reports package, as the source of a rollback can.
    assert.match(stdout, /^release: this checkout has no plugins\/reports\/package\.json; not stamped\.$/m);
    assert.ok(
      stdout.indexOf('(@scope/fake-client)') < stdout.indexOf('(@hearsay-tools/squawk)'),
      'the api-client must be published before the service',
    );
    const clientPkg = await readPkg(root, 'packages', 'api-client');
    const squawkPkg = await readPkg(root, 'packages', 'cezar');
    const webPkg = await readPkg(root, 'packages', 'web');
    assert.equal(clientPkg.version, '0.1.6');
    assert.equal(squawkPkg.version, '0.1.6');
    assert.equal(webPkg.version, '0.1.6');
    // Caret, not an exact pin — the stable-release contract, on both edges.
    assert.deepEqual(squawkPkg.devDependencies, { '@scope/fake-client': '^0.1.6' });
    assert.deepEqual(webPkg.dependencies, { '@scope/fake-client': '^0.1.6' });
    assert.deepEqual(webPkg.devDependencies, { '@scope/fake-root': '^0.1.6' });

    // The workspace root publishes nothing and must be left exactly as it was.
    const rootPkg = await readPkg(root);
    assert.equal(rootPkg.version, '0.0.0');

    const output = await readFile(join(root, 'github-output.txt'), 'utf8');
    assert.match(output, /^version=0\.1\.6$/m);
    assert.match(output, /^published=false$/m);
    assert.match(output, /^dryRun=true$/m);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a checkout with the Reports package stamps its three release fields and does not publish it', { timeout: 120_000 }, async () => {
  const root = await makeFixture('0.1.5');
  try {
    await mkdir(join(root, 'plugins', 'reports'), { recursive: true });
    const reports = {
      name: '@scope/fake-reports', version: '0.1.5', private: true, engines: { squawk: '^0.1.5', node: '>=24' },
      devDependencies: { '@hearsay-tools/squawk': '^0.1.5', react: '^19.0.0' },
    };
    await writeFile(join(root, 'plugins', 'reports', 'package.json'), JSON.stringify(reports));
    const { stdout } = await runScript(root, ['minor', '--dry-run']);
    assert.deepEqual(await readPkg(root, 'plugins', 'reports'), {
      ...reports, version: '0.2.0', engines: { squawk: '^0.2.0', node: '>=24' },
      devDependencies: { '@hearsay-tools/squawk': '^0.2.0', react: '^19.0.0' },
    });
    assert.match(stdout, /@scope\/fake-reports is private — stamped to 0\.2\.0, not published/);
    assert.doesNotMatch(stdout, /has no plugins/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a broken Reports manifest, or any other missing manifest, stops the release', { timeout: 120_000 }, async () => {
  const root = await makeFixture('0.1.5');
  try {
    await mkdir(join(root, 'plugins', 'reports'), { recursive: true });
    await writeFile(join(root, 'plugins', 'reports', 'package.json'), '{broken');
    await assert.rejects(runScript(root, ['patch', '--dry-run']), /SyntaxError/);
    await rm(join(root, 'plugins'), { recursive: true });
    await rm(join(root, 'packages', 'web', 'package.json'));
    await assert.rejects(runScript(root, ['patch', '--dry-run']), /ENOENT[^\n]*packages\/web\/package\.json/);
    assert.equal((await readPkg(root, 'packages', 'cezar')).version, '0.1.5');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a private package is stamped but never published', { timeout: 120_000 }, async () => {
  const root = await makeFixture('0.1.5');
  try {
    // Mark the client private, the way the api-client is until its contract stops moving.
    const clientPath = join(root, 'packages', 'api-client', 'package.json');
    const clientPkg = JSON.parse(await readFile(clientPath, 'utf8')) as Record<string, unknown>;
    await writeFile(clientPath, `${JSON.stringify({ ...clientPkg, private: true }, null, 2)}\n`);

    await writeFile(join(root, 'github-output.txt'), '');
    const { stdout } = await runScript(root, ['patch', '--dry-run']);

    // Stamped in lockstep — a frozen version would strand the service's pin against it.
    assert.equal((await readPkg(root, 'packages', 'api-client')).version, '0.1.6');
    assert.deepEqual((await readPkg(root, 'packages', 'cezar')).devDependencies, {
      '@scope/fake-client': '^0.1.6',
    });

    // …but never handed to npm, and the skip is stated rather than silent.
    assert.match(stdout, /@scope\/fake-client is private — stamped to 0\.1\.6, not published/);
    assert.ok(
      !/npm publish[^\n]*\(@scope\/fake-client\)/.test(stdout),
      'a private package must not be published',
    );
    assert.match(stdout, /@scope\/fake-web is private — stamped to 0\.1\.6, not published/);
    assert.match(stdout, /\(@hearsay-tools\/squawk\)/);

    const output = await readFile(join(root, 'github-output.txt'), 'utf8');
    assert.match(output, /^publishedNames=@hearsay-tools\/squawk$/m);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the existing bump publishes the committed version verbatim', { timeout: 120_000 }, async () => {
  const root = await makeFixture('2.3.4');
  try {
    await writeFile(join(root, 'github-output.txt'), '');
    await runScript(root, ['existing', '--dry-run']);
    assert.equal((await readPkg(root, 'packages', 'cezar')).version, '2.3.4');
    const output = await readFile(join(root, 'github-output.txt'), 'utf8');
    assert.match(output, /^version=2\.3\.4$/m);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a release candidate publishes under its own dist-tag with exact pins', { timeout: 120_000 }, async () => {
  const root = await makeFixture('0.1.5');
  try {
    await writeFile(join(root, 'github-output.txt'), '');
    const { stub, log } = await writeNpmStub(root);
    await runScript(root, ['patch'], {
      NODE_AUTH_TOKEN: 'npm_fake_token', npm_execpath: stub, NPM_STUB_LOG: log,
      RELEASE_VERSION: '0.1.6-rc.2', RELEASE_DIST_TAG: 'next',
    });
    const npmArgs = (await readFile(log, 'utf8')).trim().split('\n');
    assert.ok(npmArgs.length > 0 && npmArgs.every((line) => line.startsWith('publish --tag next ')), npmArgs.join('\n'));
    // The candidate's tests must run exactly this build, never a newer sibling.
    assert.deepEqual((await readPkg(root, 'packages', 'cezar')).devDependencies, { '@scope/fake-client': '0.1.6-rc.2' });
    const output = await readFile(join(root, 'github-output.txt'), 'utf8');
    assert.match(output, /^version=0\.1\.6-rc\.2$/m);
    assert.match(output, /^distTag=next$/m);
    assert.match(output, /^rootName=@hearsay-tools\/squawk$/m);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a release candidate can never take latest', { timeout: 120_000 }, async () => {
  const root = await makeFixture('0.1.5');
  try {
    await assert.rejects(runScript(root, ['patch', '--dry-run'], { RELEASE_VERSION: '0.1.6-rc.1', RELEASE_DIST_TAG: 'latest' }),
      /does not fit a release candidate/);
    assert.equal((await readPkg(root, 'packages', 'cezar')).version, '0.1.5', 'a refused target stamps nothing');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('--stamp-only stamps the planned version and publishes nothing', { timeout: 120_000 }, async () => {
  const root = await makeFixture('0.1.5');
  try {
    await writeFile(join(root, 'github-output.txt'), '');
    const { stub, log } = await writeNpmStub(root);
    await runScript(root, ['patch', '--stamp-only'], { npm_execpath: stub, NPM_STUB_LOG: log, RELEASE_VERSION: '0.1.9' });
    assert.equal((await readPkg(root, 'packages', 'cezar')).version, '0.1.9');
    assert.deepEqual((await readPkg(root, 'packages', 'web')).devDependencies, { '@scope/fake-root': '^0.1.9' });
    await assert.rejects(readFile(log, 'utf8'), { code: 'ENOENT' });
    const output = await readFile(join(root, 'github-output.txt'), 'utf8');
    assert.match(output, /^published=false$/m);
    assert.match(output, /^stamped=true$/m);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a missing NPM token forces a dry run instead of publishing', { timeout: 120_000 }, async () => {
  const root = await makeFixture('0.1.5');
  try {
    await writeFile(join(root, 'github-output.txt'), '');
    // No --dry-run flag and no NODE_AUTH_TOKEN: the script must degrade, not publish.
    const { stdout } = await runScript(root, ['minor']);
    assert.match(stdout, /forcing --dry-run/);
    const output = await readFile(join(root, 'github-output.txt'), 'utf8');
    assert.match(output, /^published=false$/m);
    assert.match(output, /^version=0\.2\.0$/m);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('OIDC without a token does not force a dry run and does not pass --provenance', { timeout: 120_000 }, async () => {
  const root = await makeFixture('0.1.5');
  try {
    await writeFile(join(root, 'github-output.txt'), '');
    const { stub, log } = await writeNpmStub(root);
    const { stdout } = await runScript(root, ['patch'], {
      NODE_AUTH_TOKEN: '',
      GITHUB_ACTIONS: 'true',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.invalid/oidc',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fake-oidc',
      npm_execpath: stub,
      NPM_STUB_LOG: log,
    });
    assert.doesNotMatch(stdout, /forcing --dry-run/);
    const output = await readFile(join(root, 'github-output.txt'), 'utf8');
    assert.match(output, /^published=true$/m);
    const npmArgs = await readFile(log, 'utf8');
    assert.match(npmArgs, /^publish /m);
    assert.doesNotMatch(npmArgs, /--dry-run/);
    // Trusted publishing generates provenance itself; a second --provenance is a duplicate.
    assert.doesNotMatch(npmArgs, /--provenance/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a token publish from Actions still passes --provenance', { timeout: 120_000 }, async () => {
  const root = await makeFixture('0.1.5');
  try {
    await writeFile(join(root, 'github-output.txt'), '');
    const { stub, log } = await writeNpmStub(root);
    await runScript(root, ['patch'], {
      NODE_AUTH_TOKEN: 'npm_fake_token',
      GITHUB_ACTIONS: 'true',
      npm_execpath: stub,
      NPM_STUB_LOG: log,
    });
    const npmArgs = await readFile(log, 'utf8');
    assert.match(npmArgs, /--provenance/);
    assert.doesNotMatch(npmArgs, /--dry-run/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a collision skips an already published package from the same commit', { timeout: 120_000 }, async () => {
  const root = await makeFixture('0.1.5');
  try {
    await writeFile(join(root, 'github-output.txt'), '');
    const stub = join(root, 'npm-cli.js');
    const log = join(root, 'npm-stub.log');
    await writeFile(
      stub,
      `const { appendFileSync, readFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
appendFileSync(process.env.NPM_STUB_LOG, \`\${process.cwd()} \${args.join(' ')}\\n\`);
if (args[0] === 'view') {
  const spec = args[1] ?? '';
  if (spec === '@hearsay-tools/squawk@0.1.6') {
    process.stdout.write(JSON.stringify({ version: '0.1.6', gitHead: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() }));
    process.exit(0);
  }
  process.exit(1);
}
if (args[0] === 'publish' && JSON.parse(readFileSync('package.json', 'utf8')).name === '@hearsay-tools/squawk') {
  process.stderr.write('npm error code E403\\n');
  process.exit(1);
}
`,
    );
    const { stdout } = await runScript(root, ['patch'], {
      NODE_AUTH_TOKEN: 'npm_fake_token',
      GITHUB_ACTIONS: 'true',
      npm_execpath: stub,
      NPM_STUB_LOG: log,
    });
    assert.match(stdout, /@hearsay-tools\/squawk@0\.1\.6 already on the registry — skipping/);
    assert.match(stdout, /npm publish[^\n]*\(@scope\/fake-client\)/);
    const output = await readFile(join(root, 'github-output.txt'), 'utf8');
    assert.match(output, /^published=true$/m);
    assert.match(output, /^publishedNames=@scope\/fake-client,@hearsay-tools\/squawk$/m);
    const npmArgs = await readFile(log, 'utf8');
    assert.match(npmArgs, /view @hearsay-tools\/squawk@0\.1\.6 version/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a publish failure that is not already on the registry still aborts', { timeout: 120_000 }, async () => {
  const root = await makeFixture('0.1.5');
  try {
    await writeFile(join(root, 'github-output.txt'), '');
    const stub = join(root, 'npm-cli.js');
    const log = join(root, 'npm-stub.log');
    await writeFile(
      stub,
      `const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.NPM_STUB_LOG, \`\${process.cwd()} \${args.join(' ')}\\n\`);
if (args[0] === 'view') process.exit(1);
if (args[0] === 'publish' && JSON.parse(readFileSync('package.json', 'utf8')).name === '@hearsay-tools/squawk') {
  process.stderr.write('npm error code E404\\n');
  process.stderr.write('404 Not Found - PUT https://registry.npmjs.org/@hearsay-tools/squawk - Not found\\n');
  process.exit(1);
}
`,
    );
    await assert.rejects(
      runScript(root, ['patch'], {
        NODE_AUTH_TOKEN: 'npm_fake_token',
        GITHUB_ACTIONS: 'true',
        npm_execpath: stub,
        NPM_STUB_LOG: log,
      }),
      (err: NodeJS.ErrnoException & { stderr?: string }) => {
        assert.doesNotMatch(err.stderr ?? '', /Trusted Publisher/);
        return true;
      },
    );
    const output = await readFile(join(root, 'github-output.txt'), 'utf8');
    assert.doesNotMatch(output, /^published=true$/m);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an OIDC publish failure prints a Trusted Publisher diagnostic hint before aborting', { timeout: 120_000 }, async () => {
  const root = await makeFixture('0.1.5');
  try {
    await writeFile(join(root, 'github-output.txt'), '');
    const stub = join(root, 'npm-cli.js');
    const log = join(root, 'npm-stub.log');
    await writeFile(
      stub,
      `const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.NPM_STUB_LOG, \`\${process.cwd()} \${args.join(' ')}\\n\`);
if (args[0] === 'view') process.exit(1);
if (args[0] === 'publish' && JSON.parse(readFileSync('package.json', 'utf8')).name === '@hearsay-tools/squawk') {
  process.stderr.write('npm error code E404\\n');
  process.stderr.write('404 Not Found - PUT https://registry.npmjs.org/@hearsay-tools%2fsquawk - Not found\\n');
  process.exit(1);
}
`,
    );
    await assert.rejects(
      runScript(root, ['patch'], {
        NODE_AUTH_TOKEN: '',
        GITHUB_ACTIONS: 'true',
        GITHUB_REPOSITORY: 'hearsay-tools/squawk',
        GITHUB_WORKFLOW_REF: 'hearsay-tools/squawk/.github/workflows/release.yml@refs/heads/main',
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.invalid/oidc',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fake-oidc',
        RELEASE_VERSION: '0.1.6-rc.1',
        RELEASE_DIST_TAG: 'next',
        npm_execpath: stub,
        NPM_STUB_LOG: log,
      }),
      (err: NodeJS.ErrnoException & { stderr?: string }) => {
        assert.match(err.stderr ?? '', /OIDC publish of @hearsay-tools\/squawk@0\.1\.6-rc\.1 failed/);
        assert.match(err.stderr ?? '', /Trusted Publisher/);
        assert.match(err.stderr ?? '', /repository hearsay-tools\/squawk, workflow release\.yml, environment production/);
        return true;
      },
    );
    const output = await readFile(join(root, 'github-output.txt'), 'utf8');
    assert.doesNotMatch(output, /^published=true$/m);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an unknown bump exits non-zero without touching the manifests', { timeout: 60_000 }, async () => {
  const root = await makeFixture('0.1.5');
  try {
    await writeFile(join(root, 'github-output.txt'), '');
    await assert.rejects(runScript(root, ['snapshot', '--dry-run']));
    assert.equal((await readPkg(root, 'packages', 'cezar')).version, '0.1.5');
    assert.equal((await readPkg(root, 'packages', 'api-client')).version, '0.1.5');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const recordedHead of ['different', 'missing', 'matching']) {
  test(`an existing publication with ${recordedHead} source is verified before finalization`, async () => {
    const root = await makeFixture();
    try {
      const { stdout: head } = await execFile('git', ['rev-parse', 'HEAD'], { cwd: root });
      const gitHead = recordedHead === 'matching' ? head.trim() : 'a'.repeat(40);
      const metadata = {
        version: '0.1.6',
        ...(recordedHead === 'missing' ? {} : { gitHead }),
      };
      const stub = join(root, 'npm-cli.js');
      await writeFile(stub, `
if (process.argv[2] === 'publish') process.exit(1);
if (process.argv[2] === 'view') console.log(process.argv.includes('gitHead') ? ${JSON.stringify(JSON.stringify(metadata))} : '0.1.6');
`);
      await writeFile(join(root, 'github-output.txt'), '');
      const run = runScript(root, ['patch'], { NODE_AUTH_TOKEN: 'fake', npm_execpath: stub });
      if (recordedHead === 'matching') {
        await run;
        assert.match(await readFile(join(root, 'github-output.txt'), 'utf8'), /^published=true$/m);
      } else {
        await assert.rejects(run, /published source|source commit/i);
        assert.doesNotMatch(await readFile(join(root, 'github-output.txt'), 'utf8'), /^published=true$/m);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('preferred release root overrides the legacy root', async () => {
  const root = await makeFixture('0.9.9');
  try {
    await runScript(root, ['patch', '--dry-run'], {HSQ_RELEASE_ROOT: root, CEZ_RELEASE_ROOT: '/missing-legacy'});
    assert.equal((await readPkg(root, 'packages', 'cezar')).version, '0.9.10');
  } finally { await rm(root, {recursive: true, force: true}); }
});
