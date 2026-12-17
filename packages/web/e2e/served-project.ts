import { descriptorPath, readTestEnv } from './agent-browser'

/**
 * The root of the project the shared server serves — where a spec seeds skills, workflows and
 * `.ai/squawk` state the server should read. test-env-up.sh serves an isolated clone of the
 * checkout, so a path derived from this file's location reaches a directory the server never
 * reads (and, in the main checkout, the live cockpit's own data dir).
 */
export function servedRoot(): string {
  const { servedRoot: root } = readTestEnv()
  if (!root) {
    throw new Error(`cezar e2e: ${descriptorPath} names no servedRoot. Re-run .ai/scripts/test-env-up.sh --force.`)
  }
  return root
}

/**
 * The served project's data directory, where its `config.json`, workflows and `runs.db` live.
 * test-env-up.sh resolves it once at boot. Deriving it here with project-paths.ts reads the
 * clone's `.git`, which a clean `squeal ci export` checkout lacks, so Squeal would leave
 * the spec out of the shared results (hearsay-tools/squawk#4768).
 */
export function servedDataDir(): string {
  const { servedDataDir: dir } = readTestEnv()
  if (!dir) {
    throw new Error(`cezar e2e: ${descriptorPath} names no servedDataDir. Re-run .ai/scripts/test-env-up.sh --force.`)
  }
  return dir
}
