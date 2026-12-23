#!/usr/bin/env node
// Decides whether a change may auto-merge. Prints QUALIFIES or DOES NOT QUALIFY,
// the size, then one line per failed rule. Exit 0 only when the change qualifies;
// an error exits 2, which counts as not qualifying.
//
// Usage: node .ai/skills/auto-merge/check.mjs --title "<PR title>" --body-file <path> [--base <rev>] [--head <rev>] [--sdlc-tools <dir>]
// The head defaults to HEAD, the base to origin/main, and the base resolves through
// `git merge-base <base> <head>` before diffing (falling back to an explicit 40-char
// base SHA in a shallow checkout when no common ancestor is present).
//
// Before a change exists: node .ai/skills/auto-merge/check.mjs --paths <file>...
// Prints OWNER APPROVAL NEEDED or NO OWNER APPROVAL NEEDED, then one line per planned
// file on the never-list. Exit 1 when a file needs explicit owner approval even under a
// merge grant (land-pr's owner paths); exit 0 otherwise.
//
// Standard eligibility rules (tier, title, size, static paths, binary files, symlinks,
// file modes, deleted tests and skip markers) delegate to `sdlc-tools pr auto-merge check
// --policy-only` using the trusted `.ai/sdlc/` policy. Conditional path rules, ratchet
// baselines and Squawk-specific content rules stay here; the rules a script cannot check
// are in SKILL.md. A rule change never auto-merges, because .ai/skills/** is on the
// never-list. check-history.mjs shows which merged PRs a changed rule would have admitted.
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { dirname, isAbsolute, join, matchesGlob, parse, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { checkBaselineGrowth, compareBaseline } from '../../../.github/scripts/baseline-growth.cjs'

// The trusted CI checkout has no installed dependencies. Accept only the overlay
// layout below; auto-merge-gates.test.cjs compares this projection with YAML.
function pathGroups(block, indent, owner) {
  const groups = []
  for (const line of block.split('\n')) {
    if (!line.startsWith(indent)) throw new Error(`Invalid overlay indentation: ${line}`)
    const text = line.slice(indent.length)
    if (text.startsWith('# ')) groups.push({ why: text.slice(2), owner, overlay: true, globs: [] })
    else {
      const match = /^- path: "([a-zA-Z0-9_.*?/@-]+)"$/.exec(text)
      if (!match || !groups.length) throw new Error(`Invalid overlay path: ${line}`)
      groups.at(-1).globs.push(match[1])
    }
  }
  if (!groups.length || groups.some(group => !group.globs.length)) throw new Error('Empty overlay path group')
  return groups
}

function topSections(text) {
  const sections = new Map()
  let current = null
  for (const line of text.replaceAll('\r\n', '\n').split('\n')) {
    if (!line.trim()) continue
    if (!line.startsWith(' ')) {
      if (line.startsWith('#')) continue
      const match = /^([a-z_]+):(?: (.+))?$/.exec(line)
      if (!match) throw new Error(`Unsupported .ai/sdlc/overlay.yaml line: ${line}`)
      const [, key, inline = ''] = match
      if (sections.has(key)) throw new Error(`Duplicate overlay section: ${key}`)
      current = { inline, lines: [] }
      sections.set(key, current)
      continue
    }
    if (!current) throw new Error(`Unexpected indented line in .ai/sdlc/overlay.yaml: ${line}`)
    current.lines.push(line)
  }
  return sections
}

function collectIndented(lines, start, indent) {
  const block = []
  let i = start
  while (i + 1 < lines.length && lines[i + 1].startsWith(indent)) block.push(lines[++i])
  return { block, next: i }
}

function parseGlobList(lines, start, key) {
  const { block, next } = collectIndented(lines, start, '    ')
  const items = block.map((line) => {
    const glob = /^- "([a-zA-Z0-9_.*?/@-]+)"$/.exec(line.slice(4))
    if (!glob) throw new Error(`Invalid auto_merge ${key} entry: ${line}`)
    return glob[1]
  })
  if (!items.length) throw new Error(`Empty auto_merge ${key} list`)
  return { items, next }
}

const AUTO_MERGE_SCALARS = {
  ceiling: (raw) => {
    if (raw !== 'composes' && raw !== 'extends') throw new Error(`Invalid auto_merge ceiling: ${raw}`)
    return ['ceiling', raw]
  },
  max_files: (raw) => {
    if (!/^[1-9]\d*$/.test(raw)) throw new Error(`Invalid auto_merge max_files: ${raw}`)
    return ['maxFiles', Number(raw)]
  },
  max_lines: (raw) => {
    if (!/^[1-9]\d*$/.test(raw)) throw new Error(`Invalid auto_merge max_lines: ${raw}`)
    return ['maxLines', Number(raw)]
  },
  blocked_types: (raw) => {
    const types = /^\[([a-z]+(?:, [a-z]+)*)\]$/.exec(raw)
    if (!types) throw new Error(`Invalid auto_merge blocked_types: ${raw}`)
    return ['blockedTypes', types[1].split(', ')]
  },
  block_breaking: (raw) => {
    if (raw !== 'true' && raw !== 'false') throw new Error(`Invalid auto_merge block_breaking: ${raw}`)
    return ['blockBreaking', raw === 'true']
  },
  block_binary: (raw) => {
    if (raw !== 'true' && raw !== 'false') throw new Error(`Invalid auto_merge block_binary: ${raw}`)
    return ['blockBinary', raw === 'true']
  },
}

function parseAutoMergeSection(lines) {
  const seen = new Set()
  const parsed = { ceiling: 'composes', blockBreaking: true, blockBinary: false, testFiles: [] }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.startsWith('  ') || line.startsWith('   ')) throw new Error(`Invalid auto_merge indentation: ${line}`)
    const text = line.slice(2)
    if (text.startsWith('#')) continue
    const match = /^([a-z_]+):(?: (.+))?$/.exec(text)
    if (!match) throw new Error(`Unsupported auto_merge entry: ${line}`)
    const [, key, raw = ''] = match
    if (seen.has(key)) throw new Error(`Duplicate auto_merge key: ${key}`)
    seen.add(key)
    if (Object.hasOwn(AUTO_MERGE_SCALARS, key)) {
      const [field, value] = AUTO_MERGE_SCALARS[key](raw)
      parsed[field] = value
    } else if (key === 'test_files' && !raw) {
      const list = parseGlobList(lines, i, key)
      parsed.testFiles = list.items
      i = list.next
    } else if (key === 'never' && !raw) {
      const { block, next } = collectIndented(lines, i, '    ')
      if (!block.length) throw new Error('Empty auto_merge never block')
      parsed.never = pathGroups(block.join('\n'), '    ', false)
      i = next
    } else {
      throw new Error(`Unsupported auto_merge key: ${key}`)
    }
  }
  if (!parsed.maxFiles || !parsed.maxLines || !parsed.blockedTypes || !parsed.never) {
    throw new Error('Missing required auto_merge policy keys')
  }
  return parsed
}

export function readPolicy(text) {
  const sections = topSections(text)
  const version = sections.get('version')
  const protectedSection = sections.get('protected')
  const autoMergeSection = sections.get('auto_merge')
  if (!version || version.inline !== '1' || version.lines.length > 0 || !protectedSection || protectedSection.inline || !autoMergeSection || autoMergeSection.inline) {
    throw new Error('Unsupported .ai/sdlc/overlay.yaml layout')
  }
  const autoMerge = parseAutoMergeSection(autoMergeSection.lines)
  return {
    ceiling: autoMerge.ceiling,
    maxFiles: autoMerge.maxFiles,
    maxLines: autoMerge.maxLines,
    blockedTypes: autoMerge.blockedTypes,
    blockBreaking: autoMerge.blockBreaking,
    blockBinary: autoMerge.blockBinary,
    testFiles: autoMerge.testFiles,
    rules: [...pathGroups(protectedSection.lines.join('\n'), '  ', true), ...autoMerge.never],
  }
}

function loadPolicy() {
  try {
    return readPolicy(readFileSync(new URL('../../sdlc/overlay.yaml', import.meta.url), 'utf8'))
  } catch (error) {
    if (!import.meta.main) throw error
    console.log(`DOES NOT QUALIFY\n- cannot read auto-merge policy: ${error.message}`)
    process.exit(2)
  }
}

const policy = loadPolicy()

// Lint scanners whose cases may grow without owner review.
const LINT_CASES = 'packages/cezar/src/lint/{blank,server-wait-*,test-wait-discipline,unit-wait-*,wait-babel-tree,wait-baseline,wait-discipline-runner,wait-oxlint,wait-source}.ts'

// Paths that never auto-merge. A `source` rule skips test files; `except` skips the
// globs it names. `unless` lets a file through when its diff only deletes
// ('deletes') or only adds ('adds') lines, or when a ratchet baseline only lowered
// or dropped entries and kept its $comment ('lowers').
export const NEVER = [
  ...policy.rules,
  { why: 'gate or test harness', owner: true, source: true, globs: ['packages/web/e2e/*.{ts,mjs}'] },
  { why: 'lint gate', source: true, except: [LINT_CASES, '**/*.baseline.json'], globs: ['packages/cezar/src/lint/**', '.oxlintrc.json'] },
  // npm run lint lowers these on its own; baseline-growth.cjs refuses a raise.
  { why: 'lint gate', unless: 'lowers', globs: [
    'packages/cezar/src/lint/**/*.baseline.json',
    'packages/cezar/src/{test-wait-discipline,test-wait-discipline-polls}.baseline.json',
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
  { why: 'build or release source', source: true, globs: ['scripts/release*.mjs', 'packages/cezar/src/release/**'] },
  { why: 'security', source: true, globs: ['packages/cezar/src/agent-config/**', 'packages/cezar/src/server-install/**'] },
]

export const TEST_FILE = /\.(test|spec|e2e|testkit)\.[cm]?[jt]sx?$/
const isSource = (path) => /^packages\/[^/]+\/src\//.test(path) && !TEST_FILE.test(path) && !path.includes('__fixtures__')
// Mock-only variables (CEZ_MOCK_*) configure offline test runners, not Squawk.
const ENV_NAME = /(?:HSQ_|CEZ_(?!MOCK_))[A-Z0-9_]+/g
const MARKER = /CEZ:[A-Z_]+/g

// Squawk-specific content rules (standard deleted-test and skip-marker checks delegate to SDLC).
const CONTENT = [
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
  for (const f of list) f.lowers = f.status === 'M' && f.path.endsWith('.baseline.json') && onlyLowers(base, head, f.path)
  const lines = (which, test) => list.filter(test).flatMap((f) => f[which])
  // A /g pattern keeps lastIndex between test() calls, so test with a copy without it.
  const matches = (re) => (l) => new RegExp(re.source, re.flags.replace('g', '')).test(l)
  return {
    files: list,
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

// SDLC wildcards include hidden entries. Node skips them. Git paths cannot
// contain NUL, so use it for a leading dot on both sides of overlay matches.
const includeHidden = path => path.replace(/(^|\/)\./g, '$1\0')
const guards = (rule, path) => !(rule.source && TEST_FILE.test(path)) && !rule.except?.some((g) => matchesGlob(path, g))
  && rule.globs.some((g) => rule.overlay ? matchesGlob(includeHidden(path), includeHidden(g)) : matchesGlob(path, g))

/** The first NEVER rule that guards a path, or undefined. */
export const neverRule = (path) => NEVER.find((rule) => guards(rule, path))

/** Whether a planned edit to a path needs explicit owner approval, as land-pr's owner paths say: a gate, or an AGENTS.md (or CLAUDE.md) at any depth. */
export const needsOwnerApproval = (path) => NEVER.some(rule => rule.owner && guards(rule, path))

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

const SDLC_POLICY_DIR = fileURLToPath(new URL('../../sdlc', import.meta.url))

function sameStringList(left, right) {
  return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((v, i) => v === right[i])
}

function isValidSdlcToolsDir(dir) {
  return typeof dir === 'string' && dir.length > 0 && existsSync(join(dir, 'src', 'sdlc_tools', '__main__.py'))
}

function semverParts(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ''))
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : [0, 0, 0]
}

function compareSemverDesc(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return b[i] - a[i]
  return 0
}

function pluginVersionFor(toolsDir) {
  for (const rel of ['../..', '../../../..']) {
    const manifest = join(toolsDir, rel, 'plugin.json')
    if (!existsSync(manifest)) continue
    try {
      const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
      if (parsed?.version) return semverParts(parsed.version)
    } catch { /* ignore unreadable manifest */ }
  }
  return [0, 0, 0]
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function addPluginCandidates(candidates, pluginDir) {
  for (const suffix of ['tools/sdlc-tools', 'skills/run-preflight/tools/sdlc-tools']) {
    const dir = join(pluginDir, suffix)
    if (isValidSdlcToolsDir(dir)) candidates.push({ dir, version: pluginVersionFor(dir) })
  }
}

export const PINNED_SDLC_COMMIT = '3a73b279b82d7e3dde399b25b339c11241574fb5'
export const PINNED_SDLC_VERSION = '1.1.0'

function discoverHomeSdlcTools(home) {
  const candidates = []
  const cachedPinned = join(home, '.cache', 'squawk-sdlc-tools', PINNED_SDLC_COMMIT, 'plugins', 'apptension-sdlc', 'tools', 'sdlc-tools')
  if (isValidSdlcToolsDir(cachedPinned)) candidates.push({ dir: cachedPinned, version: semverParts(PINNED_SDLC_VERSION) })
  for (const cacheRoot of [join(home, '.codex', 'plugins', 'cache'), join(home, '.claude', 'plugins', 'cache')]) {
    for (const org of safeReaddir(cacheRoot)) {
      const versionsDir = join(cacheRoot, org, 'apptension-sdlc')
      for (const ver of safeReaddir(versionsDir)) addPluginCandidates(candidates, join(versionsDir, ver))
    }
  }
  for (const market of safeReaddir(join(home, '.claude', 'plugins', 'marketplaces'))) {
    addPluginCandidates(candidates, join(home, '.claude', 'plugins', 'marketplaces', market, 'plugins', 'apptension-sdlc'))
  }
  addPluginCandidates(candidates, join(home, '.gemini', 'config', 'plugins', 'apptension-sdlc'))
  return candidates
}

export function resolveSdlcTools(explicitDir, env = process.env) {
  if (explicitDir !== undefined) {
    const resolved = explicitDir ? resolve(explicitDir) : ''
    if (!isValidSdlcToolsDir(resolved)) throw new Error(`invalid --sdlc-tools directory: ${explicitDir}`)
    return resolved
  }
  if (env.SDLC_TOOLS_DIR !== undefined) {
    const resolved = env.SDLC_TOOLS_DIR ? resolve(env.SDLC_TOOLS_DIR) : ''
    if (!isValidSdlcToolsDir(resolved)) throw new Error(`invalid SDLC_TOOLS_DIR directory: ${env.SDLC_TOOLS_DIR}`)
    return resolved
  }
  const homes = new Set([homedir()])
  try { homes.add(userInfo().homedir) } catch { /* ignore unavailable passwd entry */ }
  const candidates = [...homes].flatMap(discoverHomeSdlcTools).sort((a, b) => compareSemverDesc(a.version, b.version))
  if (candidates.length > 0) return candidates[0].dir
  throw new Error('sdlc-tools not found (pass --sdlc-tools <dir> or set SDLC_TOOLS_DIR)')
}

function copyTrustedTree(src, dest) {
  mkdirSync(dest, { recursive: true })
  for (const name of readdirSync(src)) {
    const from = join(src, name)
    const to = join(dest, name)
    const stat = lstatSync(from)
    if (stat.isSymbolicLink()) throw new Error(`trusted policy path must not be a symlink: ${from}`)
    if (stat.isDirectory()) copyTrustedTree(from, to)
    else if (stat.isFile()) copyFileSync(from, to)
    else throw new Error(`unsupported trusted policy entry: ${from}`)
  }
}

function policyMatches(reported) {
  return reported?.declared === true
    && reported.ceiling === policy.ceiling
    && reported.maxFiles === policy.maxFiles
    && reported.maxLines === policy.maxLines
    && sameStringList(reported.blockedTypes, policy.blockedTypes)
    && reported.blockBreaking === policy.blockBreaking
    && reported.blockBinary === policy.blockBinary
    && sameStringList(reported.testFiles, policy.testFiles)
}

function isValidSdlcPayload(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false
  const validVerdict = data.verdict === 'qualifies' || data.verdict === 'refused'
  const validReasons = Array.isArray(data.reasons) && data.reasons.every((r) => typeof r === 'string' && r.length > 0)
  const validSize = Number.isInteger(data.size?.files) && data.size.files >= 0
    && Number.isInteger(data.size?.lines) && data.size.lines >= 0
  return validVerdict && validReasons && validSize
}

function parseSdlcJson(stdout) {
  try {
    return JSON.parse(String(stdout ?? ''))
  } catch {
    throw new Error('sdlc-tools returned invalid JSON')
  }
}

export function validateSdlcVerdict(spawnResult, expectedHead) {
  if (spawnResult.error) throw new Error(`sdlc-tools failed to run: ${spawnResult.error.message}`)
  if (spawnResult.signal) throw new Error(`sdlc-tools terminated by signal ${spawnResult.signal}`)
  if (spawnResult.status !== 0 && spawnResult.status !== 3) {
    const detail = String(spawnResult.stderr || spawnResult.stdout || '').trim().split('\n')[0]
    throw new Error(`sdlc-tools exited with status ${spawnResult.status}${detail ? `: ${detail}` : ''}`)
  }
  const data = parseSdlcJson(spawnResult.stdout)
  if (!isValidSdlcPayload(data)) throw new Error('sdlc-tools returned a malformed verdict payload')
  if (data.head !== expectedHead) throw new Error(`sdlc-tools evaluated ${data.head ?? 'unknown'}, expected ${expectedHead}`)
  const consistent = data.verdict === 'qualifies'
    ? spawnResult.status === 0 && data.reasons.length === 0
    : spawnResult.status === 3 && data.reasons.length > 0
  if (!consistent) throw new Error(`sdlc-tools verdict ${data.verdict} disagreed with exit status ${spawnResult.status}`)
  if (!policyMatches(data.policy)) throw new Error('sdlc-tools did not enforce the repository auto_merge policy (upgrade sdlc-tools to >= 1.1.0)')
  return data
}

function formatSdlcReason(reason) {
  if (!reason.startsWith('tier: ')) return reason
  if (reason.includes('One-way door')) return `${reason} — remove the auto-merge label for owner review`
  return `${reason} — add "## Merge danger & rollback" with "- **Tier:** Composes" or "- **Tier:** Extends" (see .github/pull_request_template.md)`
}

function sandboxGitEnv() {
  const env = { ...process.env }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_COMMON_DIR
  delete env.GIT_INDEX_FILE
  return env
}

function commitTree(cwd, env, tree, parent) {
  const args = ['-c', 'user.name=squawk', '-c', 'user.email=squawk@invalid', '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', 'auto-merge-check']
  if (parent) args.push('-p', parent)
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim()
}

function runSdlcCheck({ baseTree, headTree, title, body, sdlcToolsDir }) {
  const objectsDir = git('rev-parse', '--path-format=absolute', '--git-path', 'objects').trim()
  const tmpRoot = mkdtempSync(join(tmpdir(), 'squawk-sdlc-check-'))
  try {
    const sandbox = join(tmpRoot, 'repo')
    const bodyFile = join(tmpRoot, 'pr-body.md')
    const gitEnv = sandboxGitEnv()
    mkdirSync(sandbox, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: sandbox, env: gitEnv, stdio: 'pipe' })
    writeFileSync(join(sandbox, '.git', 'objects', 'info', 'alternates'), `${objectsDir}\n`)
    // Synthetic two-commit history over the exact base and head trees so shallow
    // checkouts (e.g. merge_group --depth=1 fetches) never fail three-dot diffs.
    const synthBase = commitTree(sandbox, gitEnv, baseTree)
    const synthHead = commitTree(sandbox, gitEnv, headTree, synthBase)
    writeFileSync(join(sandbox, '.git', 'HEAD'), `${synthHead}\n`)
    copyTrustedTree(SDLC_POLICY_DIR, join(sandbox, '.ai', 'sdlc'))
    writeFileSync(bodyFile, body ?? '', 'utf8')
    const rawTitle = String(title ?? '')
    // Prefix leading `-` with a space so sdlc-tools never intercepts `--help`/`-h`/`--schema` as CLI flags.
    const safeTitle = rawTitle.startsWith('-') ? ` ${rawTitle}` : rawTitle
    const python = process.env.SDLC_PYTHON || 'python3'
    const spawnResult = spawnSync(
      python,
      ['-m', 'sdlc_tools', 'pr', 'auto-merge', 'check', '--base', synthBase, '--title', safeTitle, '--body-file', bodyFile, '--policy-only', '--repo', sandbox],
      {
        cwd: sandbox,
        env: { ...gitEnv, PYTHONPATH: join(sdlcToolsDir, 'src'), PYTHONDONTWRITEBYTECODE: '1' },
        encoding: 'utf8',
        maxBuffer: 64 << 20,
      },
    )
    return validateSdlcVerdict(spawnResult, synthHead)
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
}

export function pathReasons(diff) {
  const reasons = []
  for (const f of diff.files) {
    if (f.status === 'A' && f.path.endsWith('.baseline.json')) reasons.push(`new ratchet baseline: ${f.path}`)
    for (const rule of NEVER) {
      if (rule.overlay || !guards(rule, f.path)) continue
      if (rule.unless === 'deletes' && f.adds.length === 0) continue
      if (rule.unless === 'adds' && f.dels.length === 0) continue
      if (rule.unless === 'lowers' && f.lowers) continue
      reasons.push(`${rule.why}: ${f.path}`)
    }
  }
  return reasons
}

const FULL_SHA = /^[0-9a-f]{40}$/i

function resolveMergeBase(base, baseCommit, headCommit, explicitBase) {
  try {
    return git('merge-base', baseCommit, headCommit).trim()
  } catch (error) {
    if (error.status === 1) {
      // Shallow CI checkouts (e.g. merge_group --depth=1 fetches) pass exact base and
      // head SHAs without shared ancestry. Keep symbolic refs failing closed.
      if (explicitBase && FULL_SHA.test(base)
        && git('rev-parse', '--is-shallow-repository').trim() === 'true') {
        return baseCommit
      }
      throw new Error(`no common ancestor between ${base} and ${headCommit}`, { cause: error })
    }
    throw error
  }
}

function resolveCommitPair(base, head, { explicitBase = false } = {}) {
  if (typeof base !== 'string' || !base || base.startsWith('-')) throw new Error(`invalid base revision: ${base}`)
  if (typeof head !== 'string' || !head || head.startsWith('-')) throw new Error(`invalid head revision: ${head}`)
  const baseCommit = git('rev-parse', '--verify', `${base}^{commit}`).trim()
  const resolvedHead = git('rev-parse', '--verify', `${head}^{commit}`).trim()
  const resolvedBase = resolveMergeBase(base, baseCommit, resolvedHead, explicitBase)
  const baseTree = git('rev-parse', '--verify', `${resolvedBase}^{tree}`).trim()
  const headTree = git('rev-parse', '--verify', `${resolvedHead}^{tree}`).trim()
  return { resolvedBase, resolvedHead, baseTree, headTree }
}

function check({ title, body, base, head, explicitBase = false, sdlcTools }) {
  const sdlcToolsDir = resolveSdlcTools(sdlcTools)
  const { resolvedBase, resolvedHead, baseTree, headTree } = resolveCommitPair(base, head, { explicitBase })
  const sdlc = runSdlcCheck({ baseTree, headTree, title, body, sdlcToolsDir })
  const reasons = sdlc.reasons.map(formatSdlcReason)

  reasons.push(...checkBaselineGrowth({ base: resolvedBase, head: resolvedHead }).map(reason => `ratchet baseline growth: ${reason}`))

  const diff = parseDiff(resolvedBase, resolvedHead)
  reasons.push(...pathReasons(diff))
  for (const rule of CONTENT) {
    const reason = rule(diff)
    if (reason) reasons.push(reason)
  }
  return { qualifies: reasons.length === 0, files: sdlc.size.files, lines: sdlc.size.lines, reasons }
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      options: {
        title: { type: 'string' },
        body: { type: 'string' },
        'body-file': { type: 'string' },
        base: { type: 'string' },
        head: { type: 'string' },
        'sdlc-tools': { type: 'string' },
        paths: { type: 'boolean' },
      },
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
    if (values.body !== undefined && values['body-file'] !== undefined) throw new Error('pass either --body or --body-file, not both')
    const body = values['body-file'] !== undefined ? readFileSync(values['body-file'], 'utf8') : (values.body ?? '')
    const head = values.head ?? 'HEAD'
    const explicitBase = values.base !== undefined
    const base = values.base ?? 'origin/main'
    const result = check({ title: values.title, body, base, head, explicitBase, sdlcTools: values['sdlc-tools'] })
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
