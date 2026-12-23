import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { neverRule } from '../check.mjs'

const checkScript = fileURLToPath(new URL('../check.mjs', import.meta.url))
const COMPOSES_BODY = '## Merge danger & rollback\n\n- **Tier:** Composes — isolated fix.\n'

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
}

function writeAndCommit(cwd, files, message) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(cwd, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  git(cwd, 'add', '-A')
  git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message, '--allow-empty')
  return git(cwd, 'rev-parse', 'HEAD')
}

function runCheck(cwd, extraArgs) {
  return spawnSync(process.execPath, [checkScript, '--title=fix: update sample', `--body=${COMPOSES_BODY}`, ...extraArgs], {
    cwd,
    encoding: 'utf8',
  })
}

function makeDivergedRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'auto-merge-check-base-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const origin = join(root, 'origin.git')
  const work = join(root, 'work')
  mkdirSync(origin)
  git(origin, 'init', '--bare', '-q')
  mkdirSync(work)
  git(work, 'init', '-b', 'main', '-q')
  git(work, 'remote', 'add', 'origin', origin)

  const branchPoint = writeAndCommit(work, { 'packages/cezar/src/sample.ts': 'export const value = 1;\n' }, 'base')
  git(work, 'push', '-q', 'origin', 'main')

  git(work, 'checkout', '-qb', 'feature')
  const headSha = writeAndCommit(work, { 'packages/cezar/src/sample.ts': 'export const value = 2;\n' }, 'feature change')
  git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/feature')

  // Advance origin/main after the branch point with protected and test files.
  git(work, 'checkout', '-q', 'main')
  const mainTip = writeAndCommit(work, {
    '.github/workflows/main-only.yml': 'name: Main only\n',
    'packages/cezar/src/main-only.test.ts': 'export const ok = true;\n',
  }, 'newer main commit')
  git(work, 'push', '-q', 'origin', 'main')

  git(work, 'checkout', '-q', 'feature')
  return { root, origin, work, branchPoint, headSha, mainTip }
}

test('--base origin/main --head HEAD resolves merge-base and ignores newer origin/main commits', t => {
  assert.ok(neverRule('.github/workflows/main-only.yml'))
  const { work, mainTip } = makeDivergedRepo(t)

  for (const baseArg of ['origin/main', mainTip]) {
    const res = runCheck(work, ['--base', baseArg, '--head', 'HEAD'])
    assert.equal(res.status, 0, `${baseArg}: ${res.stdout}${res.stderr}`)
    assert.match(res.stdout, /^QUALIFIES\n1 files, 2 lines\n$/m)
    assert.doesNotMatch(res.stdout, /main-only/)
  }
})

test('shallow checkout falls back to explicit 40-char base SHA and still fails closed for symbolic refs without ancestry', t => {
  const { root, origin, branchPoint, headSha } = makeDivergedRepo(t)
  const shallow = join(root, 'shallow')
  mkdirSync(shallow)
  git(shallow, 'init', '-q')
  git(shallow, 'remote', 'add', 'origin', origin)
  git(shallow, 'fetch', '--no-tags', '--depth=1', 'origin', branchPoint)
  git(shallow, 'checkout', '-q', 'FETCH_HEAD')
  git(shallow, 'fetch', '--no-tags', '--depth=1', 'origin', headSha)
  git(shallow, 'fetch', '--no-tags', '--depth=1', 'origin', '+refs/heads/main:refs/remotes/origin/main')

  const exactSha = runCheck(shallow, ['--base', branchPoint, '--head', headSha])
  assert.equal(exactSha.status, 0, exactSha.stdout + exactSha.stderr)
  assert.match(exactSha.stdout, /^QUALIFIES\n1 files, 2 lines\n$/m)

  const symbolic = runCheck(shallow, ['--base', 'origin/main', '--head', headSha])
  assert.equal(symbolic.status, 2, symbolic.stdout + symbolic.stderr)
  assert.match(symbolic.stdout, /^DOES NOT QUALIFY\n- the check failed: no common ancestor/)
})

test('non-shallow checkout fails closed when --base and --head share no common ancestor', t => {
  const { work } = makeDivergedRepo(t)
  git(work, 'checkout', '-q', '--orphan', 'unrelated')
  git(work, 'rm', '-rfq', '.')
  const orphanSha = writeAndCommit(work, { 'packages/cezar/src/orphan.ts': 'export const orphan = true;\n' }, 'orphan')
  git(work, 'checkout', '-q', 'feature')

  const res = runCheck(work, ['--base', orphanSha, '--head', 'HEAD'])
  assert.equal(res.status, 2, res.stdout + res.stderr)
  assert.match(res.stdout, /^DOES NOT QUALIFY\n- the check failed: no common ancestor/)
})
