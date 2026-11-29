import { useWorkspaceConfig } from '@/api/queries'
import type { PathBases } from '@/lib/short-path'
import { useActiveProjectRoot } from './project-location'

/** The bases Settings shortens paths against: the server user's home, and the active project's
 *  root inside a project (none in the global area, where no project is active). */
export function usePathBases(): PathBases {
  const home = useWorkspaceConfig().data?.homeDir ?? null
  const root = useActiveProjectRoot()
  return { home, root }
}
