// @vitest-environment node
import { readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createVitest } from 'vitest/node'

const SCREEN_TEST_PATTERN = /^packages\/cezar\/src\/features\/[^/]+\/screen-src\/.*\.test\.tsx?$/

function screenTestsOnDisk(repoRoot: string): string[] {
  const featuresDir = join(repoRoot, 'packages/cezar/src/features')
  const found: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (/\.test\.tsx?$/.test(entry.name)) {
        found.push(relative(repoRoot, full).replaceAll('\\', '/'))
      }
    }
  }
  for (const feature of readdirSync(featuresDir, { withFileTypes: true })) {
    if (!feature.isDirectory()) continue
    try {
      walk(join(featuresDir, feature.name, 'screen-src'))
    } catch {
      // Feature has no screen-src folder.
    }
  }
  return found.sort()
}

function assertScreenUnitDiscovery(
  onDisk: readonly string[],
  discoveredByProject: ReadonlyMap<string, readonly string[]>,
): void {
  if (onDisk.length === 0) throw new Error('Expected at least one screen-src test file on disk')
  const webScreenTests = (discoveredByProject.get('web') ?? []).filter((file) => SCREEN_TEST_PATTERN.test(file)).sort()
  if (webScreenTests.length === 0) {
    throw new Error('Vitest web project discovered zero screen-src test files (check packages/web/vitest.config.ts include globs)')
  }
  const missing = onDisk.filter((file) => !webScreenTests.includes(file))
  if (missing.length > 0) {
    throw new Error(`Vitest web project missed screen-src test file(s): ${missing.join(', ')}`)
  }
  const serverScreenTests = (discoveredByProject.get('server') ?? []).filter((file) => SCREEN_TEST_PATTERN.test(file)).sort()
  if (serverScreenTests.length > 0) {
    throw new Error(`Vitest server project must exclude screen-src test file(s): ${serverScreenTests.join(', ')}`)
  }
}

describe('screen-src unit test discovery', () => {
  it('fails when the web runner discovers no screen-src test file or server double-runs one', () => {
    const sample = ['packages/cezar/src/features/reports/screen-src/reports-screen.test.tsx']
    expect(() => assertScreenUnitDiscovery(sample, new Map([['web', ['packages/web/src/routes.test.tsx']]])))
      .toThrow(/discovered zero screen-src test files/)
    expect(() => assertScreenUnitDiscovery(
      [...sample, 'packages/cezar/src/features/automations/screen-src/editor.test.tsx'],
      new Map([['web', sample]]),
    )).toThrow(/missed screen-src test file/)
    expect(() => assertScreenUnitDiscovery(sample, new Map([['web', sample], ['server', sample]])))
      .toThrow(/server project must exclude/)
  })

  it('discovers every on-disk screen-src test file in the web Vitest project and excludes them from server', async () => {
    const repoRoot = resolve(import.meta.dirname, '../../../..')
    const onDisk = screenTestsOnDisk(repoRoot)
    const vitest = await createVitest('test', {
      root: repoRoot,
      project: ['server', 'web'],
      watch: false,
    })
    try {
      const specs = await vitest.globTestSpecifications()
      const byProject = new Map<string, string[]>()
      for (const spec of specs) {
        const file = relative(repoRoot, spec.moduleId).replaceAll('\\', '/')
        const list = byProject.get(spec.project.name) ?? []
        list.push(file)
        byProject.set(spec.project.name, list)
      }
      assertScreenUnitDiscovery(onDisk, byProject)
      expect(onDisk.length).toBeGreaterThanOrEqual(2)
    } finally {
      await vitest.close()
    }
  })
})
