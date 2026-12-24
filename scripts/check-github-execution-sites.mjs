#!/usr/bin/env node
/** Structural proof for GitHub execution routing (Slice 1). */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

async function sources(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...await sources(path))
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) out.push(path)
  }
  return out
}
const files = await sources('packages/cezar/src')
const allowed = new Set(['packages/cezar/src/features/github/github-create-pr.ts', 'packages/cezar/src/server/checkout.ts'])
const violations = []
for (const file of files) {
  const source = await readFile(file, 'utf8')
  if (file.endsWith('/git-command.ts') || file.endsWith('/github-cli.ts') || file.endsWith('.testkit.ts')) continue
  if (!allowed.has(file) && /\b(?:execFile|spawn|execFileSync)\s*\(\s*['"](?:git|gh)['"]/.test(source)) violations.push(`${file}: direct git/gh child process; use an approved executor`)
}
if (violations.length) { console.error(violations.join('\n')); process.exitCode = 1 }
else console.log(`GitHub execution-site inventory passed (${files.length} production files classified).`)
