import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { runtimeImports } from '../core/module-imports.testkit.ts';

const cezar = resolve(import.meta.dirname, '../..');
const web = resolve(cezar, '../web');
const PEERS = ['react', 'react-dom', 'react-router', '@testing-library/react', '@tanstack/react-query'];
// The consumer's own test environment. It is not a peer of the kit.
const CONSUMER_DEPENDENCIES = [...PEERS, 'jsdom'];
const RUNTIME = ['cockpit-kit.js', 'cockpit-kit-test.js', 'cockpit-kit-shared.js'];

// An external plugin's checkout: the built package and the peers it installs, nothing else.
let consumer: string;
let dist: string;

beforeAll(() => {
  consumer = mkdtempSync(join(tmpdir(), 'cockpit-kit-consumer-'));
  const pkg = join(consumer, 'node_modules/@hearsay-tools/squawk');
  dist = join(pkg, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'external-plugin', type: 'module', private: true }));
  const exports = { './cockpit-kit': './dist/cockpit-kit.js', './cockpit-kit/test': './dist/cockpit-kit-test.js' };
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@hearsay-tools/squawk', type: 'module', exports }));
  for (const dependency of CONSUMER_DEPENDENCIES) {
    const link = join(consumer, 'node_modules', dependency);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(realpathSync(join(web, 'node_modules', dependency)), link);
  }
  for (const script of ['build-cockpit-kit-runtime.mjs', 'build-cockpit-kit-types.mjs']) {
    execFileSync(process.execPath, [join(cezar, 'scripts', script), dist], { stdio: 'pipe' });
  }
}, 120_000);

afterAll(() => {
  rmSync(consumer, { recursive: true, force: true });
});

it('writes the runtime entries, their one shared chunk and the test kit declarations', () => {
  expect(readdirSync(dist).sort()).toEqual([...RUNTIME, 'cockpit-kit-test.d.ts', 'cockpit-kit.d.ts'].sort());
  expect(readFileSync(join(dist, 'cockpit-kit-test.d.ts'), 'utf8')).toBe(readFileSync(join(web, 'src/plugin-kit/test-public.d.ts'), 'utf8'));
});

it('imports only the shared chunk and the consumer peers at run time', () => {
  const peer = (specifier: string) => PEERS.some(name => specifier === name || specifier.startsWith(`${name}/`));
  for (const file of RUNTIME) {
    const specifiers = new Set(runtimeImports(readFileSync(join(dist, file), 'utf8'), file));
    expect([...specifiers].filter(specifier => specifier !== './cockpit-kit-shared.js' && !peer(specifier)), file).toEqual([]);
    expect(specifiers.has('./cockpit-kit-shared.js'), file).toBe(file !== 'cockpit-kit-shared.js');
  }
});

// Node loads the package as an external plugin's Vitest run would: through its exports, outside this workspace.
const SCREEN = `
  import { createElement, useEffect, useState } from 'react'
  import { pluginApiRequest, useActiveProjectId } from '@hearsay-tools/squawk/cockpit-kit'
  function Screen() {
    const [reply, setReply] = useState('pending')
    useEffect(() => { pluginApiRequest('/ping').then(value => setReply(value.pong), error => setReply(String(error))) }, [])
    return createElement('p', null, String(useActiveProjectId()) + ' ' + reply)
  }
  export const ui = createElement(Screen)
`;
const SCREEN_TEST = `
  import { JSDOM } from 'jsdom'
  const { window } = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
  for (const key of Object.getOwnPropertyNames(window)) if (!(key in globalThis)) globalThis[key] = window[key]
  Object.assign(globalThis, { window, document: window.document })
  const { ui } = await import('./screen.js')
  const { renderWithCockpitKit } = await import('@hearsay-tools/squawk/cockpit-kit/test')
  const requests = []
  const onPluginApi = request => { requests.push({ url: request.url, method: request.method }); return { pong: 'stubbed' } }
  // The route carries no project id, so only the shared ProjectScopeContext can name it.
  const view = renderWithCockpitKit(ui, { projectId: 'demo', initialEntries: ['/'], routes: children => children, onPluginApi })
  const text = await view.findByText(/stubbed|Error/).then(node => node.textContent, () => view.container.textContent)
  view.unmount()
  process.stdout.write(JSON.stringify({ text, requests }))
  process.exit(0)
`;

it('gives a screen and its test one project scope and one plugin request stub', () => {
  writeFileSync(join(consumer, 'screen.js'), SCREEN);
  writeFileSync(join(consumer, 'screen.test.js'), SCREEN_TEST);
  const result = JSON.parse(execFileSync(process.execPath, ['screen.test.js'], { cwd: consumer, encoding: 'utf8' }));
  expect(result).toEqual({ text: 'demo stubbed', requests: [{ url: '/api/v1/p/demo/ping', method: 'GET' }] });
});
