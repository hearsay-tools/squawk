#!/usr/bin/env node
// Decides whether a change may auto-merge. Prints QUALIFIES or DOES NOT QUALIFY,
// the size, then one line per failed rule. Exit 0 only when the change qualifies;
// an error exits 2, which counts as not qualifying.
//
// Usage: node .ai/skills/auto-merge/check.mjs --title "<PR title>" [--base <rev>] [--head <rev>]
// The head defaults to HEAD, the base to the merge base of origin/main and the head.
//
// Before a change exists: node .ai/skills/auto-merge/check.mjs --paths <file>...
// Prints OWNER APPROVAL NEEDED or NO OWNER APPROVAL NEEDED, then one line per planned
// file on the never-list. Exit 1 when a file needs explicit owner approval even under a
// merge grant (land-pr's owner paths); exit 0 otherwise.
//
// The constants below are the policy; the rules a script cannot check are in
// SKILL.md. Tighten either by editing it. A rule change never auto-merges, because
// .ai/skills/** is on the never-list. check-history.mjs shows which merged PRs a
// changed rule would have admitted.
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, matchesGlob, parse, relative, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { PIN_DIRS, checkBaselineGrowth, compareBaseline } from '../../../.github/scripts/baseline-growth.cjs'

const MAX_FILES = 10
const MAX_LINES = 400
const BLOCKED_TYPES = new Set(['feat'])

// Lint scanners whose cases may grow without owner review.
const LINT_CASES = 'packages/cezar/src/lint/{blank,server-wait-*,test-wait-discipline,unit-wait-*,wait-babel-tree,wait-baseline,wait-discipline-runner,wait-oxlint,wait-source}.ts'

// Paths that never auto-merge. A `source` rule skips test files; `except` skips the
// globs it names. `unless` lets a file through when its diff only deletes
// ('deletes') or only adds ('adds') lines, or when a ratchet baseline only lowered
// or dropped entries and kept its $comment ('lowers'). In a pin directory, deleting a
// pin file drops an entry; adding one is never a lowering.
export const NEVER = [
  { why: 'gate or test harness', globs: [
    '.github/workflows/**', '.github/codex/**', '.github/schemas/**', '.github/actionlint.yaml',
    '.github/scripts/{auto-merge-check,baseline-growth*,test-budget*,rerun-label-gates*,change-surface,change-surface-readers,queue-ci-proof,pr-test-proof,pr-test-input,review-threads,review-signal,review-apps,review-router,pr-readiness,pre-pr-review,require-e2e-passed,release-*,pr-snapshot,ci-test-sequencer,cockpit-test-sequencer,vitest-rerun-reset,merge-queue-admission,merge-recommendation*}.*',
    '.github/scripts/{check-clones,check-spec-status,check-citations,check-markdown-links,range-notes,squeal-e2e-coverage,change-coupling,api-budget,missing-patches,merge-vitest-coverage,failure-diagnostics,vitest-worker-count,vitest-coverage-tests,vitest-file-duration,repeat-e2e-inputs}.*',
    '.github/scripts/{*.workflow,auto-merge-gates,auto-merge-admission,auto-merge-arm}.test.cjs', '.github/actions/**',
    '**/vitest.config.ts', '**/vitest.setup.ts',
    'squeal.config.json',
    'scripts/{test-changed,test-inputs,test-git-env,prepr,direct-importers,check-typecheck-coverage,test-home-env,test-browser-home-env,test-home-setup,test-install-marker,test-sandbox,test-package,ci-test-selection,check-workspace-resolution}.mjs',
    '.ai/scripts/**', '**/tsconfig*.json',
    'packages/cezar/src/{test-outbound-guard,test-launch-guard,home/test-home-selector,stubborn-child,core/built-in-runner-ids}.testkit.ts',
    // The lint rule cez/stubborn-test-child exempts the helper and its cockpit copy (hearsay-tools/squawk#3941).
    'packages/web/src/test/stubborn-child.ts',
  ] },
  { why: 'gate or test harness', source: true, globs: ['packages/web/e2e/*.{ts,mjs}'] },
  { why: 'lint gate', source: true, except: [LINT_CASES, '**/*.baseline.json'], globs: ['packages/cezar/src/lint/**', '.oxlintrc.json'] },
  // npm run lint lowers these on its own; baseline-growth.cjs refuses a raise.
  { why: 'lint gate', unless: 'lowers', globs: [
    'packages/cezar/src/lint/**/*.baseline.json',
    'packages/cezar/src/{test-wait-discipline,test-wait-discipline-polls}.baseline.json',
    ...PIN_DIRS.map((dir) => `${dir}/**`),
    'packages/web/src/test/{card-2-contrast,search-params-discipline,unit-wait-discipline}.baseline.json',
  ] },
  { why: 'guard test change', unless: 'adds', globs: [
    'packages/cezar/src/server/{contract-parity*,route-parity,versioned-surface,bc-route-inventory,typed-bodies,api-types,origin-guard,host-guard}.test.ts',
    'packages/cezar/src/{contract-import-boundaries,contract-subpaths,test-wait-discipline,pack-check}.test.ts',
    'packages/cezar/src/lint/**/*.{test,testkit}.ts', LINT_CASES,
    'packages/cezar/test/e2e/inline-contract.test.ts',

    'packages/web/src/test/{api-client-subpaths,e2e-wait-discipline}.test.ts', 'packages/web/src/design-guardian.test.ts',
    'packages/web/src/test/wait-baseline.ts',
  ] },
  { why: 'agent instructions or contracts', globs: [
    '**/AGENTS.md', '**/CLAUDE.md', 'VISION.md', 'CONVENTIONS.md', 'CODE_REVIEW.md', 'SDLC.md', 'AGENT_PROTOCOL.md',
    '.ai/specs/2026-09-04-harness-parity-matrix.md', '.ai/skills/**', '.ai/agentic.config.json', '.ai/trackers/**',
    '.ai/browsers/**', 'docs/sdlc/**', 'packages/web/e2e/README.md', 'packages/web/docs/**',
    '{.agents,.claude,.codex,.cursor,.opencode}/**',
  ] },
  { why: 'prompt text that ships', source: true, globs: [
    'packages/cezar/src/{handoff,planner}.ts', 'packages/cezar/src/features/{workers,conversations}/launch-part.ts',
    'packages/cezar/src/features/automations/prompts.ts', 'packages/cezar/src/task-files/lifecycle.ts',
    'packages/cezar/src/runs/auto-name.ts', 'packages/cezar/src/ci-wait/tools.ts',
  ] },
  { why: 'dependencies, build or release', globs: [
    '**/package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '**/package-lock.json', 'alias-cezarion/**',
    '**/.npmrc', '**/.gitattributes', '**/.gitmodules', 'CHANGELOG.md', '**/LICENSE*',
  ] },
  { why: 'build or release source', source: true, globs: [
    'scripts/release*.mjs', 'packages/cezar/src/release/**',
    'packages/cezar/scripts/{check-pack,copy-runner-assets,inline-contract,sync-readme,install-as-command}.mjs',
    'packages/cezar/src/pack-check.ts', 'packages/web/vite.config.ts', 'packages/web/index.html',
    'packages/web/{product-identity.ts,src/lib/build-env.ts}', 'packages/cezar/scripts/product-identity.mjs',
  ] },
  { why: 'security', source: true, globs: [
    'packages/cezar/src/server/{capabilities,validators,upgrade-router,ws,provider-auth-runtime,provider-action-gate,fs-browse,open-in-app,open-in-terminal,wsl}.ts',
    'packages/cezar/src/agent-config/**',
    'packages/cezar/src/core/{secret-redaction,agent-env,shell-env,provider-auth,agent-profiles,codex-permissions,opencode-permissions,codex-approvals}.ts',
    'packages/cezar/src/workspace/{agent-accounts,agent-profiles}.ts',
    'packages/cezar/src/core/{session-credentials,execution-identity,task-actor-policy}.ts', 'packages/cezar/src/workflows/types.ts',
    'packages/cezar/src/server-install/**',
    'packages/cezar/src/{skills-remote,install-as-command}.ts',
    'packages/web/src/api/agent-accounts.ts',
    'packages/web/src/routes/task-thread/{link-safety-dialog,task-link}.tsx',
  ] },
  { why: 'stored state or deletion', source: true, globs: [
    'packages/cezar/src/runs/{run-database,run-row,raw-record,legacy-index,store-open-error,run-claims,retention,agent-tmpdir-removal}.ts',
    'packages/cezar/src/workspace/{migrations,config}.ts', 'packages/cezar/src/paths.ts',
    'packages/cezar/src/{git-worktree-release,autosave-cleanup}.ts', 'packages/cezar/src/runs/scratch-cleanup.ts', 'packages/cezar/src/workspaces/workspace.ts',
  ] },
]

export const TEST_FILE = /\.(test|spec|e2e|testkit)\.[cm]?[jt]sx?$/
const isSource = (path) => /^packages\/[^/]+\/src\//.test(path) && !TEST_FILE.test(path) && !path.includes('__fixtures__')
// Mock-only variables (CEZ_MOCK_*) configure offline test runners, not Squawk.
const ENV_NAME = /(?:HSQ_|CEZ_(?!MOCK_))[A-Z0-9_]+/g
const MARKER = /CEZ:[A-Z_]+/g

// Content rules: each takes the parsed diff and returns a reason, or nothing.
const CONTENT = [
  (d) => d.deletedTests.length > 0 && `deletes a test file: ${d.deletedTests.join(', ')}`,
  (d) => d.added((f) => TEST_FILE.test(f.path), /\.(skip|only|todo|fails)\b/) && 'adds .skip, .only, .todo or .fails to a test',
  (d) => d.added((f) => f.path.includes('parity'), /exempt/i) && 'adds a parity exemption',
  (d) => {
    const edited = d.files.filter((f) => matchesGlob(f.path, '**/__fixtures__/**/*.expected.*') && f.status !== 'A')
    return edited.length > 0 && `changes a golden fixture's expected output: ${edited.map((f) => f.path).join(', ')}`
  },
  (d) => d.changed((f) => f.path === '.env.example', ENV_NAME) && 'changes an HSQ_* or CEZ_* entry in .env.example',
  (d) => {
    const changed = d.newOrGone(ENV_NAME)
    return changed.length > 0 && `adds or removes an HSQ_* or CEZ_* variable: ${changed.join(', ')}`
  },
  (d) => d.changed((f) => f.path === 'packages/cezar/src/server/server.ts', /app\.use\(\s*['"]\/api\/\*|isLoopbackHostHeader|cors\(|localHandoff/) && 'changes the request-origin guard in server.ts',
  (d) => d.changed((f) => f.path.startsWith('packages/cezar/src/runs/') && isSource(f.path), /user_version|SCHEMA_VERSION/) && 'changes a schema version',
  (d) => {
    const changed = d.newOrGone(MARKER)
    return changed.length > 0 && `adds or removes a CEZ: marker: ${changed.join(', ')}`
  },
]

function git(...args) {
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], { encoding: 'utf8', maxBuffer: 256 << 20, stdio: 'pipe' })
}

function names(lines, pattern) {
  return [...new Set(lines.flatMap((l) => l.match(pattern) ?? []))]
}

// A key that names a file (`files: { "src/a.ts": 1200 }`) is an entry a lowering may drop. Any other
// key is a field the ratchet reads, such as `limit` or a site's `count`.
const ENTRY_KEY = /[./]/

// The fields every object at a location carries. Arrays share one location; entry keys share `*`.
function fieldsAt(value, at = '$', out = new Map()) {
  if (Array.isArray(value)) for (const item of value) fieldsAt(item, `${at}[]`, out)
  else if (value !== null && typeof value === 'object') {
    const fields = Object.keys(value).filter((key) => !ENTRY_KEY.test(key))
    out.set(at, out.has(at) ? out.get(at).filter((key) => fields.includes(key)) : fields)
    for (const [key, item] of Object.entries(value)) fieldsAt(item, ENTRY_KEY.test(key) ? `${at}.*` : `${at}.${key}`, out)
  }
  return out
}

// Whether every object in `after` keeps the fields its location carried in `before`.
function keepsFields(before, after) {
  const required = fieldsAt(before)
  const keeps = (value, at) => {
    if (Array.isArray(value)) return value.every((item) => keeps(item, `${at}[]`))
    if (value === null || typeof value !== 'object') return true
    return (required.get(at) ?? []).every((key) => Object.hasOwn(value, key))
      && Object.entries(value).every(([key, item]) => keeps(item, ENTRY_KEY.test(key) ? `${at}.*` : `${at}.${key}`))
  }
  return keeps(after, '$')
}

// A changed ratchet baseline that only lowered or dropped entries: nothing grew, no field went
// missing and its $comment stayed.
function onlyLowers(base, head, path) {
  try {
    const [before, after] = [base, head].map((rev) => JSON.parse(git('show', `${rev}:${path}`)))
    return before?.$comment === after?.$comment && keepsFields(before, after) && compareBaseline(before, after).length === 0
  } catch {
    return false
  }
}

const isPin = (path) => path.endsWith('.json') && PIN_DIRS.some((dir) => path.startsWith(`${dir}/`))

function parseDiff(base, head) {
  // --raw -z: ":<old mode> <new mode> <old sha> <new sha> <status>\0<path>\0" per file.
  const files = new Map()
  const raw = git('diff', '--raw', '--no-renames', '-z', base, head).split('\0')
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [oldMode, newMode, , , status] = raw[i].slice(1).split(' ')
    files.set(raw[i + 1], { path: raw[i + 1], status, oldMode, newMode, adds: [], dels: [] })
  }
  let file = null
  let inHunk = false
  for (const line of git('diff', '-U0', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', base, head).split('\n')) {
    if (line.startsWith('diff --git a/')) {
      // With --no-renames both sides name the same path: "diff --git a/<p> b/<p>".
      file = files.get(line.slice(13, 13 + (line.length - 16) / 2)) ?? null
      inHunk = false
    } else if (line.startsWith('@@')) inHunk = true
    else if (file && inHunk && line.startsWith('+')) file.adds.push(line.slice(1))
    else if (file && inHunk && line.startsWith('-')) file.dels.push(line.slice(1))
  }
  const list = [...files.values()]
  for (const f of list) f.lowers = isPin(f.path) ? f.status === 'D' || (f.status === 'M' && onlyLowers(base, head, f.path))
    : f.status === 'M' && f.path.endsWith('.baseline.json') && onlyLowers(base, head, f.path)
  const lines = (which, test) => list.filter(test).flatMap((f) => f[which])
  // A /g pattern keeps lastIndex between test() calls, so test with a copy without it.
  const matches = (re) => (l) => new RegExp(re.source, re.flags.replace('g', '')).test(l)
  return {
    files: list,
    // Renames are not deletions: -M reports a moved test file as R, not D.
    deletedTests: git('diff', '--name-only', '--diff-filter=D', '-M', base, head).split('\n').filter((p) => TEST_FILE.test(p)),
    lines,
    added: (test, re) => lines('adds', test).some(matches(re)),
    changed: (test, re) => [...lines('adds', test), ...lines('dels', test)].some(matches(re)),
    // Names in changed source lines that the base source never had, or the head source no longer has.
    newOrGone(pattern) {
      const at = (rev) => {
        let out = ''
        try {
          out = git('grep', '-h', '-o', '-P', pattern.source, rev, '--', 'packages', ':!**/*.test.*', ':!**/__fixtures__/**')
        } catch (error) {
          if (error.status !== 1) throw error // 1 means no match
        }
        return new Set(out.split('\n'))
      }
      const inSource = (f) => isSource(f.path)
      const added = names(lines('adds', inSource), pattern)
      const removed = names(lines('dels', inSource), pattern)
      const before = added.length > 0 ? at(base) : new Set()
      const after = removed.length > 0 ? at(head) : new Set()
      return [...added.filter((n) => !before.has(n)), ...removed.filter((n) => !after.has(n))]
    },
  }
}

const guards = (rule, path) => !(rule.source && TEST_FILE.test(path)) && !rule.except?.some((g) => matchesGlob(path, g))
  && rule.globs.some((g) => matchesGlob(path, g))

/** The first NEVER rule that guards a path, or undefined. */
export const neverRule = (path) => NEVER.find((rule) => guards(rule, path))

/** Whether a planned edit to a path needs explicit owner approval, as land-pr's owner paths say: a gate, or an AGENTS.md (or CLAUDE.md) at any depth. */
export const needsOwnerApproval = (path) => /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/.test(path) || neverRule(path)?.why === 'gate or test harness'

/** The name of the entry in `dir` that `name` opens: its own spelling on a case-insensitive file system. */
export function entrySpelling(dir, name, readdir = readdirSync) {
  const names = readdir(dir)
  return names.includes(name) ? name : names.find((n) => n.toLowerCase() === name.toLowerCase()) ?? name
}

// Resolves a path one part at a time, as the file system does: a symlink is followed
// before a later '..' part, also when its target is a planned new file. A missing
// part is a planned new file or directory.
function realPath(file, cwd, links = 0) {
  const root = isAbsolute(file) ? parse(file).root : ''
  let path = realpathSync(root || cwd)
  for (const part of file.slice(root.length).split(sep === '/' ? '/' : /[\\/]/)) {
    if (part === '' || part === '.') continue
    const parent = path
    path = part === '..' ? dirname(parent) : join(parent, part)
    if (existsSync(path)) path = realpathSync(part === '..' ? path : join(parent, entrySpelling(parent, part)))
    else if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      if (links >= 40) throw new Error(`${file}: too many levels of symbolic links`)
      path = realPath(readlinkSync(path), dirname(path), links + 1)
    }
  }
  return path
}

/** A planned file as a repository path, from a path relative to `cwd` or absolute, after symlinks. */
export function repositoryPath(file, root, cwd = process.cwd()) {
  const path = relative(realpathSync(root), realPath(file, cwd))
  if (path === '' || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) {
    throw new Error(`${file} is outside the repository`)
  }
  return path.split(sep).join('/')
}

/** The --paths report for planned files. */
export function plannedPaths(paths) {
  const lines = []
  for (const path of paths) {
    const rule = neverRule(path)
    if (needsOwnerApproval(path)) lines.push(`- owner approval, ${rule?.why ?? 'agent instructions'}: ${path}`)
    else if (rule) lines.push(`- never auto-merges, ${rule.why}: ${path}`)
  }
  const owner = paths.some(needsOwnerApproval)
  return { owner, text: [owner ? 'OWNER APPROVAL NEEDED' : 'NO OWNER APPROVAL NEEDED', ...lines].join('\n') }
}

export function pathReasons(diff) {
  const reasons = []
  for (const f of diff.files) {
    if (f.status === 'A' && f.path.endsWith('.baseline.json')) reasons.push(`new ratchet baseline: ${f.path}`)
    if ([f.oldMode, f.newMode].some((m) => m === '120000' || m === '160000')) reasons.push(`symlink or submodule: ${f.path}`)
    else if (f.status === 'M' && f.oldMode !== f.newMode) reasons.push(`changes the file mode: ${f.path}`)
    for (const rule of NEVER) {
      if (!guards(rule, f.path)) continue
      if (rule.unless === 'deletes' && f.adds.length === 0) continue
      if (rule.unless === 'adds' && f.dels.length === 0) continue
      if (rule.unless === 'lowers' && f.lowers) continue
      reasons.push(`${rule.why}: ${f.path}`)
    }
  }
  return reasons
}

function check({ title, base, head }) {
  const reasons = []
  const type = /^(\w+)(\([^)]*\))?(!)?: \S/.exec(title ?? '')
  if (!type) reasons.push('the title is not a Conventional Commits title')
  else if (BLOCKED_TYPES.has(type[1])) reasons.push(`the title type is ${type[1]}`)
  else if (type[3]) reasons.push('the title marks a breaking change (!)')

  // -M counts a rename once, as GitHub does. A binary file shows '-' for its counts.
  const numstat = git('diff', '--numstat', '-M', base, head).split('\n').filter(Boolean).map((l) => l.split('\t'))
  const lines = numstat.reduce((sum, [a, d]) => sum + (Number(a) || 0) + (Number(d) || 0), 0)
  if (numstat.length > MAX_FILES) reasons.push(`changes ${numstat.length} files (limit ${MAX_FILES})`)
  if (lines > MAX_LINES) reasons.push(`changes ${lines} lines (limit ${MAX_LINES})`)
  for (const [a, , path] of numstat) if (a === '-') reasons.push(`binary file: ${path}`)

  reasons.push(...checkBaselineGrowth({ base, head }).map(reason => `ratchet baseline growth: ${reason}`))

  const diff = parseDiff(base, head)
  reasons.push(...pathReasons(diff))
  for (const rule of CONTENT) {
    const reason = rule(diff)
    if (reason) reasons.push(reason)
  }
  return { qualifies: reasons.length === 0, files: numstat.length, lines, reasons }
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      options: { title: { type: 'string' }, base: { type: 'string' }, head: { type: 'string' }, paths: { type: 'boolean' } },
      allowPositionals: true,
    })
    if (values.paths) {
      if (positionals.length === 0) throw new Error('--paths needs at least one file')
      const root = git('rev-parse', '--show-toplevel').trim()
      const report = plannedPaths(positionals.map((file) => repositoryPath(file, root)))
      console.log(report.text)
      process.exit(report.owner ? 1 : 0)
    }
    if (positionals.length > 0) throw new Error(`unexpected argument: ${positionals[0]}`)
    const head = values.head ?? 'HEAD'
    const base = values.base ?? git('merge-base', 'origin/main', head).trim()
    const result = check({ title: values.title, base, head })
    console.log(result.qualifies ? 'QUALIFIES' : 'DOES NOT QUALIFY')
    console.log(`${result.files} files, ${result.lines} lines`)
    for (const reason of result.reasons) console.log(`- ${reason}`)
    process.exit(result.qualifies ? 0 : 1)
  } catch (error) {
    console.log('DOES NOT QUALIFY')
    console.log(`- the check failed: ${String(error.stderr || error.message).trim().split('\n')[0]}`)
    process.exit(2)
  }
}
