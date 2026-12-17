import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

test('nightly producers pin only the HSQ release channel', () => {
  for (const name of ['nightly']) {
    const workflow = parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
    const steps = Object.values(workflow.jobs).flatMap(job => job.steps ?? []);
    const producers = steps.filter(step => step.env?.HSQ_RELEASE_CHANNEL !== undefined);
    assert.equal(producers.length, 1);
    assert.equal(producers[0].env.HSQ_RELEASE_CHANNEL, 'nightly');
    assert.equal(steps.some(step => step.env?.CEZ_RELEASE_CHANNEL !== undefined), false);
  }
});

test('E2E builder pins the HSQ flag over a conflicting inherited value', async () => {
  const { execFileSync } = await import('node:child_process');
  for (const path of ['../.ai/scripts/build-e2e.sh']) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8');
    const prefix = source.match(/unset VITE_CEZ_E2E\nNODE_ENV=production [^\n]*?(?=npm run build)/)?.[0];
    assert.ok(prefix, path);
    const result = execFileSync('sh', ['-c', `${prefix} "$ENV_TEST_NODE" -e 'process.stdout.write(process.env.VITE_HSQ_E2E + ":" + process.env.VITE_CEZ_E2E)'`], {
      env: {...process.env, ENV_TEST_NODE: process.execPath, VITE_HSQ_E2E: '0', VITE_CEZ_E2E: '0'}, encoding: 'utf8',
    });
    assert.equal(result, '1:undefined', path);
  }
});

test('the public configuration table includes each supported HSQ name', () => {
  const contract = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  const configuration = readFileSync(new URL('../docs/configuration.md', import.meta.url), 'utf8').split('Useful environment variables:')[1].split('### Troubleshooting:')[0];
  for (const name of new Set(contract.match(/(?:VITE_)?HSQ_[A-Z0-9_]+/g))) assert.ok(configuration.includes('`' + name), name);
});
