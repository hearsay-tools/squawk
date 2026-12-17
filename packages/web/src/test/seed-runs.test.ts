// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { seedRuns } from '../../e2e/seed-runs'

it('writes seeded runs to .ai/squawk/runs.json without creating .ai/cezar', () => {
  const root = mkdtempSync(join(tmpdir(), 'cez-seed-squawk-'))
  try {
    seedRuns(root, [{ id: 'fresh-run', title: 'Fresh run' }])
    expect(existsSync(join(root, '.ai/squawk/runs.json'))).toBe(true)
    expect(existsSync(join(root, '.ai/cezar'))).toBe(false)
    const records = JSON.parse(readFileSync(join(root, '.ai/squawk/runs.json'), 'utf8')) as Array<{ id: string }>
    expect(records.map(record => record.id)).toEqual(['fresh-run'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('rejects duplicate fixture ids before the importer can discard a record', () => {
  const root = mkdtempSync(join(tmpdir(), 'cez-seed-duplicates-'))
  try {
    expect(() => seedRuns(root, [{ id: 'same', title: 'First' }, { id: 'same', title: 'Second' }]))
      .toThrow('Duplicate seed run id: same')
    expect(existsSync(join(root, '.ai/squawk/runs.json'))).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
