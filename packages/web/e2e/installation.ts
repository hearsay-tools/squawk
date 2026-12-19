import { resolve } from 'node:path'
import { bundledRunnerIds } from '../../cezar/src/plugin/bundled-runners.ts'
import { installation, resolvePlugins, verifyPlugins } from '../../../.ai/scripts/browser-plugins.mjs'

const build = resolve(import.meta.dirname, '../../../.ai/qa/build/cezar')
/**
 * The built CLI a spec spawns when it needs its OWN Squawk rather than the shared test env
 * (a pinned `seedRuns` fixture, an empty repo, a second project).
 *
 * Exported from here rather than re-derived per spec because it is one fact about the build
 * layout, and it has moved twice: from a root-level `dist/` into the workspace package, and
 * then out of `packages/cezar/dist` (the production build) into the e2e bootstrap's ignored
 * mirror, `.ai/qa/build/cezar` (`.ai/scripts/build-e2e.sh`).
 */
export let squawkCli = resolve(build, 'dist/index.js')
let expected: string[] | null = null

/** Vitest runs setup before importing each spec. Non-test callers keep the regular CLI. */
export function selectInstallation(file: string): void {
  expected = resolvePlugins(file)
  squawkCli = resolve(build, expected ? `sets/${installation(expected)}` : '.', 'dist/index.js')
}

export function requireSharedInstallation(): void {
  if (expected) throw new Error('An isolated spec cannot attach to the shared server')
}

export async function checkFixtureInstallation(response: Response): Promise<Error | undefined> {
  if (!expected) return void await response.body?.cancel()
  const { plugins } = await response.json() as { plugins: unknown }
  try {
    verifyPlugins(expected, plugins, bundledRunnerIds())
  } catch (cause) {
    return new Error(`Fixture plugin mismatch: ${String(cause)}`, { cause })
  }
  return undefined
}
