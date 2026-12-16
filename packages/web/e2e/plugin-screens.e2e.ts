import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { Home } from '../../cezar/src/home/home.ts'
import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { focusWithKeyboard } from './contrast'
import { pollFor } from './poll'
import { settleVisual } from './visual-ready'
import { spawnViteFixture, stopViteFixture, viteFixturePath, waitForViteFixture } from './vite-fixture'
// fixture-server starts: 1

const setup = `export default function setup(api) {
  api.registerCockpitScreen({ id: 'notes', title: 'Notes', route: '/p/notes',
    entryPath: import.meta.dirname + '/screen.mjs', stylePath: import.meta.dirname + '/style.css' })
  api.registerCockpitNavigation({ id: 'notes', scope: 'project', icon: 'notes', order: 75,
    label: 'Notes', target: { kind: 'page', path: '/p/notes' } })
}`

// Hook calls fail with a second React, router or Query instance. The project comes from the shell.
const screen = `import { useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useLocation } from 'react-router'
import { Button, ListDetailScreen, useActiveProjectId, useRunners } from '@hearsay-tools/squawk/cockpit-kit'
export default function Notes() {
  const [count, setCount] = useState(0)
  const project = useActiveProjectId()
  const location = useLocation()
  const runners = useRunners()
  if (location.pathname.endsWith('/list')) return jsx(ListDetailScreen, {
    title: 'Notes', route: 'notes', fetchDetail: async () => '<p>Draft</p>',
    fetchPage: async () => ({ items: [{ id: 'a', title: 'Draft', subtitle: 'Source', subtitleTo: '/p/notes' }] })
  })
  return jsxs('section', { id: 'notes', 'aria-label': 'Project notes', children: [
    jsx('h1', { children: 'Notes for ' + project }),
    jsx('p', { children: location.pathname }),
    jsx(Button, { id: 'note', onClick: () => setCount(count + 1), disabled: !runners.isSuccess,
      children: 'Add note (' + count + ')' })
  ] })
}`

let server: ChildProcess | undefined
let viteServer: ChildProcess | undefined
let browser: AgentBrowser
let root: string

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  await stopViteFixture(viteServer)
  if (root) rmSync(root, { recursive: true, force: true })
})

async function start(repo: string, env: NodeJS.ProcessEnv, origin?: string) {
  const port = origin ? new URL(origin).port : '0'
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', repo, '--port', port, '--no-open'], { env })
  return await waitForFixtureServer(server, origin ? { expectedOrigin: origin } : {})
}

it('shares the built cockpit runtime with a host screen and forgets the screen on restart', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'hsq-screen-')))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const env = fixtureServeEnv(repo)
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env })
  const home = Home.sandbox(env.CEZ_HOME!)
  Home.seedBytes(home, home.workspaceConfig, Buffer.from(JSON.stringify({ projects: [{ id: 'demo', root: repo }] })))
  const plugin = join(home.plugins, 'notes')
  mkdirSync(plugin, { recursive: true })
  writeFileSync(join(plugin, 'index.mjs'), setup)
  writeFileSync(join(plugin, 'screen.mjs'), screen)
  writeFileSync(join(plugin, 'style.css'), '@layer components { #notes { padding: 23px } }')
  const base = await start(repo, env)
  const project = await bootProjectId(base)
  const url = `${base}/p/${project}`
  browser = AgentBrowser.open(`plugin-screens-${process.pid}`)
  browser.setViewport(1440, 900)
  browser.goto(`${url}/`)
  const link = '[data-slot="view-tabs"] a[aria-label="Notes"]'
  settleVisual(browser, link, { idle: true })
  browser.click(link)
  settleVisual(browser, '#note:enabled', { idle: true })
  expect(browser.text('#notes h1')).toBe(`Notes for ${project}`)
  expect(browser.evaluate(`getComputedStyle(document.querySelector('#notes')).paddingTop`)).toBe('23px')
  browser.click('#note')
  browser.waitForFunction(`document.querySelector('#note')?.textContent === 'Add note (1)'`)
  browser.setViewport(360, 640)
  browser.goto(`${url}/p/notes/detail`)
  settleVisual(browser, '#note:enabled', { idle: true })
  expect(browser.text('#notes p')).toBe(`/p/${project}/p/notes/detail`)
  expect(browser.evaluate(`document.querySelector('#note').getBoundingClientRect().height`)).toBeGreaterThanOrEqual(44)
  browser.goto(`${url}/p/notes/list`)
  const row = '[data-slot="list-detail-row"]'
  settleVisual(browser, row, { idle: true })
  focusWithKeyboard(browser, '[data-item-id="a"]')
  const hit = browser.evaluate(`(() => {
    const row = document.querySelector('${row}')
    const sub = row.querySelector('.list-detail-sublink').getBoundingClientRect()
    const x = row.getBoundingClientRect().right - 10, y = sub.top + sub.height / 2
    return { x, y, height: sub.height, outline: getComputedStyle(row).outlineStyle,
      overlay: getComputedStyle(row.querySelector('[data-item-id]'), '::after').position }
  })()`) as { x: number; y: number; height: number; outline: string; overlay: string }
  expect(hit).toMatchObject({ outline: 'solid', overlay: 'absolute' })
  expect(hit.height).toBeGreaterThanOrEqual(44)
  browser.tapAt(hit.x, hit.y)
  settleVisual(browser, '[data-slot="list-detail-reader"] iframe', { idle: true })
  browser.goto('about:blank')
  await stopFixtureServer(server)
  rmSync(plugin, { recursive: true })
  await start(repo, env, base)
  browser.goto(`${url}/p/notes`)
  browser.waitForFunction(`document.body.innerText.includes('Page not found')`)
  expect(browser.count('#notes')).toBe(0)
  expect((await fetch(`${base}/api/v1/cockpit/screens/notes/entry.mjs`)).status).toBe(404)
}, 120_000)

it('loads a plugin screen through the Vite dev import map with one shared React instance', async () => {
  const html = '<html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>'
  const moduleSource = `import React, { useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useLocation } from 'react-router'
import { Button, useActiveProjectId, useRunners } from '@hearsay-tools/squawk/cockpit-kit'
export default function DevNotes() {
  globalThis.__screenReact = React
  const [count, setCount] = useState(0)
  const project = useActiveProjectId()
  const location = useLocation()
  const runners = useRunners()
  return jsxs('section', { id: 'dev-notes', children: [
    jsx('h1', { children: 'Dev notes for ' + project }),
    jsx('p', { children: location.pathname }),
    jsx(Button, { id: 'dev-note', onClick: () => setCount(count + 1), disabled: !runners.isSuccess,
      children: 'Add note (' + count + ')' }),
  ] })
}`
  const entryUrl = `data:text/javascript;base64,${Buffer.from(moduleSource).toString('base64')}`
  const tsx = `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    import { QueryClientProvider } from '@tanstack/react-query'
    import { MemoryRouter, Route, Routes } from 'react-router'
    import { ProjectScopeProvider } from '../../src/api/project-scope-context'
    import { createQueryClient } from '../../src/api/query-client'
    import { PluginScreenHost } from '../../src/routes/plugin-screens/plugin-screen-host'
    ;(globalThis as Record<string, unknown>).__hostReact = React
    window.fetch = async (input) => {
      const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname
      if (path.endsWith('/runners')) return new Response(JSON.stringify({ runners: [] }), { headers: { 'content-type': 'application/json' } })
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
    }
    const client = createQueryClient()
    const devScreen = { id: 'dev-notes', scope: 'project' as const, title: 'Dev notes', route: '/dev-notes', entryUrl: ${JSON.stringify(entryUrl)} }
    createRoot(document.getElementById('root')!).render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/p/demo/dev-notes']}>
          <Routes>
            <Route path="/p/:projectId/*" element={<ProjectScopeProvider projectId="demo"><PluginScreenHost screen={devScreen} /></ProjectScopeProvider>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  `
  viteServer = spawnViteFixture({ name: 'plugin-screen-source-mode', html, tsx })
  const origin = await waitForViteFixture(viteServer)
  const pageUrl = `${origin}${viteFixturePath({ name: 'plugin-screen-source-mode' })}`
  await pollFor(async signal => (await fetch(pageUrl, { signal })).ok || undefined, () => 'source-mode vite fixture did not start', { tries: 60 })
  if (!browser) browser = AgentBrowser.open(`plugin-screens-${process.pid}`)
  browser.setViewport(1440, 900)
  browser.goto(pageUrl)
  browser.waitForFunction(`document.querySelector('#dev-note:enabled') !== null`)
  const proof = browser.evaluate(`(() => ({
    importMap: JSON.parse(document.querySelector('script[type="importmap"]')?.textContent ?? '{}'),
    sameReact: globalThis.__hostReact === globalThis.__screenReact && typeof globalThis.__hostReact?.useState === 'function',
    heading: document.querySelector('#dev-notes h1')?.textContent,
    pathname: document.querySelector('#dev-notes p')?.textContent,
  }))()`) as { importMap: { imports?: Record<string, string> }; sameReact: boolean; heading: string; pathname: string }
  expect(proof.importMap.imports).toEqual({
    react: '/src/plugin-kit/react-shim.ts',
    'react/jsx-runtime': '/src/plugin-kit/jsx-runtime-shim.ts',
    'react-router': '/src/plugin-kit/react-router-shim.ts',
    '@hearsay-tools/squawk/cockpit-kit': '/src/plugin-kit/index.ts',
  })
  expect(proof.sameReact).toBe(true)
  expect(proof.heading).toBe('Dev notes for demo')
  expect(proof.pathname).toBe('/p/demo/dev-notes')
  browser.click('#dev-note')
  browser.waitForFunction(`document.querySelector('#dev-note')?.textContent === 'Add note (1)'`)
}, 120_000)
