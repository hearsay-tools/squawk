import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Home } from '../../cezar/src/home/home.ts'
import { HomeStore } from '../../cezar/src/home/store.ts'

import { fixtureServeEnv, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import type { RegistryProject } from './workspace-registry'

export type ProjectsFixture = {
  baseUrl: string
  bootProject: string
  /** Holds every repository, and is deleted by `stop`. */
  dir: string
  /** Replace the registry. The server reads it per request, so the next page load sees it. */
  writeProjects(projects: readonly RegistryProject[]): void
  /** Every registered project, the boot project first. */
  projects: readonly RegistryProject[]
  /** Stop the server and its children, then delete every repository. */
  stop(): Promise<void>
}

/**
 * A server of the spec's own over throwaway Git repositories: the boot project and `others`, in
 * registry order. The shared server can still prepare a repository a spec registered while the
 * spec's teardown deletes it (hearsay-tools/squawk#5699), so a spec that registers its own
 * repositories owns the server that reads them. `seed` runs before the server starts.
 */
export async function startProjectsFixture(
  prefix: string,
  others: ReadonlyArray<{ id: string; name: string; lastOpenedAt?: string }> = [],
  seed?: (rootOf: (id: string) => string) => void,
): Promise<ProjectsFixture> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  try {
    const rootOf = (id: string) => join(dir, id)
    const projects: RegistryProject[] = [
      { id: 'boot', name: 'boot', lastOpenedAt: '2026-07-20T12:00:00Z' },
      ...others,
    ].map((project) => ({ lastOpenedAt: '2026-07-20T00:00:00Z', ...project, root: rootOf(project.id), addedAt: '2026-07-20T00:00:00Z', source: 'local' }))
    for (const { root } of projects) execFileSync('git', ['init', '-q', '-b', 'main', root], { stdio: 'ignore' })
    const boot = rootOf('boot')
    execFileSync('git', ['-C', boot, '-c', 'user.name=E2E', '-c', 'user.email=e2e@example.test', 'commit', '-q', '--allow-empty', '-m', 'fixture'], { stdio: 'ignore' })
    execFileSync('git', ['-C', boot, 'remote', 'add', 'origin', 'https://github.com/example/projects-fixture.git'], { stdio: 'ignore' })
    seed?.(rootOf)

    const env = fixtureServeEnv(boot)
    const home = Home.sandbox(env.HSQ_HOME!)
    mkdirSync(home.root, { recursive: true })
    const writeProjects = (next: readonly RegistryProject[]) =>
      new HomeStore(home).restoreFile(home.workspaceConfig, Buffer.from(`${JSON.stringify({ projects: next }, null, 2)}\n`))
    writeProjects(projects)

    const server = spawnFixtureServer([squawkCli, 'serve', '--repo', boot, '--port', '0', '--no-open'], { env })
    const baseUrl = await waitForFixtureServer(server)
    const stop = async () => {
      await stopFixtureServer(server)
      rmSync(dir, { recursive: true, force: true })
    }
    return { baseUrl, dir, bootProject: 'boot', projects, writeProjects, stop }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}
