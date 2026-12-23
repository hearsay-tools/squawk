import { BUILT_IN_RUNNER_IDS } from './src/core/built-in-runner-ids.testkit.ts'
import { configureTestHome } from '../../scripts/test-home-setup.mjs'
import { configureTestHomeSelector } from './src/home/test-home-selector.testkit.ts'
import { checkWorkspaceResolution } from '../../scripts/check-workspace-resolution.mjs'

checkWorkspaceResolution()

import { lstatSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { afterAll, afterEach, beforeEach } from 'vitest'
import { strictRunExits, throwRunExitViolations } from './src/runs/run-exits.ts'
import { installOutboundGuard, throwOutboundRefusals } from './src/test-outbound-guard.testkit.ts'
import { installLaunchGuard, throwLaunchRefusals } from './src/test-launch-guard.testkit.ts'

import { createTestSandbox, hideHostCommands, linkSharedOmpNatives, osTempRoot, removeTestSandboxes } from '../../scripts/test-sandbox.mjs'

// Squawk task worktrees pin TMPDIR under the repo (`.ai/squawk/tmp/<runId>`). That
// makes `os.tmpdir()` land inside a git worktree, so suites that mkdtemp a
// "non-repo" path still resolve `git rev-parse --show-toplevel` to the host
// project. Pin temp to a real OS temp sandbox first, before anything else that
// calls `tmpdir()`.
// `createTestSandbox` prefers a fixed OS temp root over the inherited TMPDIR
// (which may be inside the repo). The sandbox names this worker, so the next
// worker removes it when this one dies before `afterAll`; a signal removes it
// before the worker ends (hearsay-tools/cezarion#1395). The name keeps its
// length: the agent temp fallback under it must fit the unix socket budget.
const sandboxTemp = createTestSandbox('cez-vitest-tmp-')
// One V8 bytecode compile cache shared across server Vitest workers so spawned Node mock-runner
// children reuse compiled scripts across files and workers instead of recompiling per spawn
// (hearsay-tools/squawk#5786). Kept outside `sandboxTemp` so it survives per-file cleanup and
// never triggers sandbox-process scans; falls back inside `sandboxTemp` if the OS temp root
// refuses creation or the shared path is not an owner-only (0700) directory owned by this user.
const sharedCompileCache = (() => {
  const uid = process.getuid?.()
  const dir = join(osTempRoot(), `cez-vitest-compile-cache-${uid ?? 'shared'}`)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const stat = lstatSync(dir)
    if (stat.isDirectory() && (uid === undefined || (stat.uid === uid && (stat.mode & 0o777) === 0o700))) {
      return dir
    }
  } catch {
    // Fall back to a private cache inside this worker's own sandbox.
  }
  const fallback = join(sandboxTemp, 'node-compile-cache')
  try {
    mkdirSync(fallback, { recursive: true, mode: 0o700 })
    return fallback
  } catch {
    return undefined
  }
})()
const sandboxGitConfig = join(sandboxTemp, 'gitconfig')
// No automatic maintenance (hearsay-tools/cezarion#1279): Git 2.54+ repacks in a
// detached process after a commit or fetch, and that repack deletes loose objects
// while a test still clones, copies or removes the repository. Same settings as
// scripts/test-git-env.mjs.
writeFileSync(sandboxGitConfig, '[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n')
process.env.TMPDIR = sandboxTemp
process.env.TMP = sandboxTemp
process.env.TEMP = sandboxTemp

// No test may start a host runner CLI by its default name (hearsay-tools/cezarion#1916): the real
// omp ran model discovery over the network and unpacked 120 MB into every sandbox home
// (hearsay-tools/cezarion#2453). CI has none of these, so every host now resolves them as CI does,
// to ENOENT. A test that sets its own binary or PATH still runs what it names. Set once per file,
// like the task keys below. The mirror directories live in the sandbox and go with it.
// Each runner's CLI is named after its runner id; Antigravity's CLI is also installed as `agy`.
const HOST_RUNNER_COMMANDS = [...BUILT_IN_RUNNER_IDS, 'agy']
process.env.PATH = hideHostCommands(HOST_RUNNER_COMMANDS, join(sandboxTemp, 'path'))
// Nor the host gh, which answers with the developer's login and leaves its state in the sandbox
// (hearsay-tools/squawk#2459), nor a browser opener (hearsay-tools/squawk#2369). They live in
// /usr/bin, which is too large to mirror for every file, so a stub first on PATH refuses each one
// with exit 127. A test that sets its own binary or PATH still runs what it names.
const REFUSED_HOST_COMMANDS = ['gh', 'xdg-open', 'open']
if (process.platform !== 'win32') {
  const refused = join(sandboxTemp, 'refused')
  mkdirSync(refused)
  for (const name of REFUSED_HOST_COMMANDS) {
    writeFileSync(join(refused, name), `#!/bin/sh\necho '${name}: server unit tests refuse the host command (vitest.setup.ts)' >&2\nexit 127\n`, { mode: 0o755 })
  }
  process.env.PATH = `${refused}${delimiter}${process.env.PATH}`
}

// Nothing in this suite may write to the developer's own `~/.cezar`. Most cases pin
// `HSQ_HOME` themselves, but the pin is one global for the whole worker and their
// `afterEach` deletes it — so a write that outlives its test (a timeout is enough)
// used to resolve the real home and replace the project registry with the fixture's.
//
// This file removes the unpinned state entirely: every worker gets a sandbox home,
// and the pin is restored around every test, so a case that drops it can only leave
// the NEXT write pointed at the sandbox. A test that wants the unpinned default
// deletes the variable inside its own body (see `src/paths.test.ts`) — that still
// works, because this hook runs after the test, not during it. The write guard in
// `assertSquawkHomeWriteIsSandboxed` catches whatever still slips through.
// Both homes live inside `sandboxTemp`, so its exit, signal and dead-owner cleanup removes them too.
const sandboxUserHome = mkdtempSync(join(sandboxTemp, 'cez-vitest-user-home-'))
const sandboxHome = mkdtempSync(join(sandboxUserHome, 'cez-vitest-home-'))
// A test that starts the real omp would unpack its 373 MB native addon into this
// home. Select the shared cache before the XDG sandbox pins below.
// Every sandbox home reads it from one shared cache instead
// (hearsay-tools/cezarion#1911); without that cache omp unpacks here, as before.
linkSharedOmpNatives(sandboxUserHome)


const testHome = configureTestHome({ userHome: sandboxUserHome, squawkHome: sandboxHome })

configureTestHomeSelector(home => testHome.select(home?.rootOverride ?? home?.root))
const pinSandboxHome = testHome.pinHome

// Nor may a test resolve the developer's own agent folders (hearsay-tools/cezarion#1361).
// `agentHomePaths()` and the default agent account read `HOME` and each agent's own
// variable, so two tests passed locally only because `~/.pi/agent` and `~/.omp/agent`
// existed, and failed on a fresh CI runner. Every worker gets an empty user home, the
// variables that move an agent home are cleared, and both are restored around every test.
// A test that needs a populated home sets its own in its `beforeEach` (see the omp block
// in `src/server/agent-profiles-api.test.ts`): this hook runs before theirs.

const pinSandboxUserHome = testHome.pinUserHome

// Squawk tasks inherit host wrappers, deployment mode and feature flags. Suites
// assume default executables, local mode and default feature flags — clear the
// host values so a suite run inside a task worktree matches CI. Cases that set
// an override themselves still win: this hook runs before theirs.
const HOST_BIN_AND_MODE_KEYS = [
  'HSQ_CLAUDE_BIN', // Use the default Claude executable, not the host wrapper.
  'HSQ_CODEX_BIN', // Use the default Codex executable, not the host wrapper.
  'HSQ_OPENCODE_BIN', // Use the default OpenCode executable, not the host wrapper.
  'HSQ_PI_BIN', // Use the default Pi executable, not the host wrapper.
  'HSQ_OMP_BIN', // Use the default OMP executable, not the host wrapper.
  'HSQ_REMOTE', // Keep local-mode capabilities unless the test opts into hosted mode.
  'HSQ_AUTOMATIONS', // Restore default-on automations unless the test opts out.
  'HSQ_PREVIEW', // Restore default-on Preview unless the test opts out.
  'HSQ_HIDE_TOKEN_METRICS', // Keep token and cost metrics shown unless the test hides them.
  'HSQ_HIDE_TOKEN_USAGE',
  'HSQ_HIDE_COST',
  'HSQ_AGENT_TMPDIR', // Keep the repo-local task temp directory unless the test sets a base.
] as const

const clearHostBinAndModeOverrides = (): void => {
  for (const key of HOST_BIN_AND_MODE_KEYS) delete process.env[key]
}

// configureTestHome already cleared both prefixes once per file. Do not clear task
// keys, DRY_RUN or FOLLOWUPS per test: suites can set them in beforeAll.
const pinSandboxTemp = (): void => {
  process.env.TMPDIR = sandboxTemp
  process.env.TMP = sandboxTemp
  process.env.TEMP = sandboxTemp
  if (sharedCompileCache) process.env.NODE_COMPILE_CACHE = sharedCompileCache
}

const pinGitEnvironment = (): void => {
  process.env.GIT_CONFIG_GLOBAL = sandboxGitConfig
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.GIT_AUTHOR_NAME = 'Cezar Tests'
  process.env.GIT_AUTHOR_EMAIL = 'tests@cezar.invalid'
  process.env.GIT_COMMITTER_NAME = 'Cezar Tests'
  process.env.GIT_COMMITTER_EMAIL = 'tests@cezar.invalid'
}

pinSandboxTemp()
pinSandboxHome()
pinSandboxUserHome()
pinGitEnvironment()
clearHostBinAndModeOverrides()
beforeEach(() => {
  pinSandboxTemp()
  pinSandboxHome()
  pinSandboxUserHome()
  pinGitEnvironment()
  clearHostBinAndModeOverrides()
})
// Registered before any suite's own hooks, so vitest runs it last on the way out —
// after a case's `afterEach` has deleted the pin / restored a host override.
afterEach(() => {
  pinSandboxTemp()
  pinSandboxHome()
  pinSandboxUserHome()
  pinGitEnvironment()
  clearHostBinAndModeOverrides()
})
// One failed removal no longer skips the next one (hearsay-tools/cezarion#1395). The helper
// first stops every process a test left running in the sandbox, so none rebuilds it after
// removal (hearsay-tools/cezarion#2453), and keeps the three retries for one-shot late writes.
afterAll(() => removeTestSandboxes([sandboxHome, sandboxUserHome, sandboxTemp]))
// A run status write the run exit table does not declare is written, then fails the test it
// happened in after the test ran (hearsay-tools/cezarion#1804, ADR 0056). Production logs one
// warning per violation instead.
strictRunExits()
afterEach(throwRunExitViolations)
// No code in a test worker may reach a server the test did not start (hearsay-tools/cezarion#2367):
// a mutant that ran the real cockpit discovery instead of the injected one started tasks on the
// live cockpit. The guard refuses the connection before transport, and this hook fails the test
// that made it. It patches this process only: a child process a test spawns is not guarded
// (hearsay-tools/cezarion#2368), and Stryker activates mutants in the worker, never in a child.
installOutboundGuard()
afterEach(throwOutboundRefusals)
// Nor may it start a real Chromium or dev server the test did not ask for (hearsay-tools/squawk#2369):
// a mutant that picks the real preview dependency in place of the injected one launched the host's
// Chromium, or ran the fixture's dev command. The guard refuses the spawn in this process, as the
// outbound guard does; a file that launches one on purpose calls `allowLaunches`.
installLaunchGuard()
afterEach(throwLaunchRefusals)
