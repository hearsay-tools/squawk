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
