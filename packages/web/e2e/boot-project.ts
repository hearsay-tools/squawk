/**
 * The id of the project a server booted in — the `/p/<projectId>` prefix every cockpit URL
 * carries since the multi-project spec's step 3.2.
 *
 * Specs resolve it from the live server rather than deriving it from the fixture's folder name:
 * the slug is allocated by the registry (lowercased, deduplicated), so only the server knows it.
 */
export async function bootProjectId(baseUrl: string): Promise<string> {
  const { bootProject } = (await (await fetch(`${baseUrl}/api/v1/projects`)).json()) as {
    bootProject: string
  }
  if (!bootProject) throw new Error(`cezar e2e: ${baseUrl}/api/v1/projects named no boot project`)
  return bootProject
}

export type BootForge = { kind: string; available: boolean } | null

/**
 * The boot project's forge, read once for every spec that gates on it (hearsay-tools/squawk#4516).
 * Health describes the boot project; a registered boot project's registry row names its forge too,
 * and the cockpit reads that row. A row that disagrees with health throws, so a gap between the
 * two fails the spec instead of silently dropping its GitHub assertions. An unregistered boot
 * project (a server started in a task worktree) has no row: health alone describes it.
 */
export async function bootProjectForge(baseUrl: string): Promise<BootForge> {
  const read = async <T>(path: string): Promise<T> => {
    const res = await fetch(`${baseUrl}${path}`)
    if (!res.ok) throw new Error(`cezar e2e: GET ${path} answered ${res.status}`)
    return (await res.json()) as T
  }
  const health = await read<{ forge: { kind: string; available?: boolean } | null }>('/api/v1/health')
  const registry = await read<{ projects: Array<{ id: string; forge?: string | null }>; bootProject: string | null }>('/api/v1/projects')
  const forge = health.forge === null ? null : { kind: health.forge.kind, available: health.forge.available === true }
  const row = registry.projects.find((project) => project.id === registry.bootProject)
  if (row !== undefined && (row.forge ?? null) !== (forge?.kind ?? null)) {
    throw new Error(`cezar e2e: health names forge ${forge?.kind ?? 'none'} but the registry row of ${row.id} names ${row.forge ?? 'none'}`)
  }
  return forge
}
