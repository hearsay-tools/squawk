import { useWorkspaceConfig } from '@/api/queries'
import { shortPath, type PathBases } from '@/lib/short-path'
import { useActiveProjectRoot } from './project-location'

/** The bases Settings shortens paths against: the server user's home, and the active project's
 *  root inside a project (none in the global area, where no project is active). */
export function usePathBases(): PathBases {
  const home = useWorkspaceConfig().data?.homeDir ?? null
  const root = useActiveProjectRoot()
  return { home, root }
}

/** A path as Settings file lists write it: repo-relative with no `./` prefix (`.claude/settings.json`),
 *  `~/…` under home, else the full path. A header naming the open file uses it too, so both agree. */
export function listPath(path: string, bases: PathBases): string {
  const short = shortPath(path, bases)
  return /^\.[/\\]/.test(short) ? short.slice(2) : short
}
