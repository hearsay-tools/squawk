import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pollFor } from './poll'
import { stopFixtureServer } from './fixture-server'

const announcements = new WeakMap<ChildProcess, () => string | undefined>()
const fixtureDirs = new WeakMap<ChildProcess, string>()

/** A page the Vite fixture serves: its HTML and the `fixture.tsx` module the HTML loads. */
export type ViteFixture = {
  /** Fixed per spec (never from `process.pid` or another per-run value): it names the URL folder `/.e2e-fixtures/<name>/`, and a name that changes per run stops Squeal from recording results. */
  name: string
  html: string
  /** Imports the cockpit through `../../src/...`, as from `packages/web/.e2e-fixtures/<name>/`. */
  tsx: string
}

/** The page's URL under a fixture server's origin. */
export function viteFixturePath(fixture: Pick<ViteFixture, 'name'>): string {
  return `/.e2e-fixtures/${fixture.name}/index.html`
}

/**
 * Start Vite over one fixture page. The files go to a temp folder outside the repository, and
 * the server loads them under `packages/web/.e2e-fixtures/<name>/` without writing there: a
 * folder created under `packages/web/` makes Squeal leave the spec out of the shared results
 * (hearsay-tools/squawk#4768). Stop it with `stopViteFixture`, which removes the folder.
 */
export function spawnViteFixture(fixture: ViteFixture): ChildProcess {
  const dir = mkdtempSync(join(tmpdir(), 'cez-vite-fixture-'))
  writeFileSync(join(dir, 'index.html'), fixture.html)
  writeFileSync(join(dir, 'fixture.tsx'), fixture.tsx)
  const child = spawn(process.execPath, [resolve(import.meta.dirname, 'fixtures/vite-server.mjs'), dir, fixture.name], {
    cwd: resolve(import.meta.dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
  })
  fixtureDirs.set(child, dir)
  let output = '', failure: Error | undefined
  child.stdout!.setEncoding('utf8')
  child.stdout!.on('data', chunk => { output = (output + String(chunk)).slice(-16_384) })
  child.stderr!.on('data', () => {})
  child.once('error', error => { failure = error })
  announcements.set(child, () => {
    if (failure) throw failure
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Vite fixture exited before readiness')
    return /^fixture → (http:\/\/127\.0\.0\.1:\d+)\r?$/m.exec(output)?.[1]
  })
  return child
}

export async function waitForViteFixture(child: ChildProcess): Promise<string> {
  try {
    return await pollFor(() => announcements.get(child)!(), () => 'Vite did not announce its listener', { timeoutMs: 45_000, tries: Infinity })
  } catch (error) {
    await stopViteFixture(child)
    throw error
  }
}

/** Stop the server, then remove its fixture folder. */
export async function stopViteFixture(child: ChildProcess | undefined): Promise<void> {
  if (!child) return
  try {
    await stopFixtureServer(child)
  } finally {
    const dir = fixtureDirs.get(child)
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
}
