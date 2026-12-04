import { CheckIcon, ChevronDownIcon } from 'lucide-react'
import { useMemo } from 'react'

import { groupArtifacts, type PublishedArtifact } from '@open-mercato/cezar-api-client/contract/artifacts'
import { useArtifacts } from '@/api/queries'
import { RelativeTime } from '@/components/data-primitives'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { isHtmlPath } from '@/lib/html-report'

import { formatFileSize } from './worktree-files'

/** All published versions in the same artifact group, ordered oldest (`v1`) to newest (`vN`).
 *  Returns an empty list while loading, on error, or when no published artifact is shown.
 *  Pass `{ htmlOnly: true }` in the report reader so mixed-format `--key` groups match the
 *  HTML-only Reports shelf and never offer non-HTML snapshots the report tab cannot render. */
export function useArtifactVersions(
  runId: string,
  artifact: PublishedArtifact | undefined,
  options?: { htmlOnly?: boolean },
): readonly PublishedArtifact[] {
  const list = useArtifacts(runId, artifact !== undefined)
  const htmlOnly = options?.htmlOnly ?? false
  return useMemo(() => {
    if (!artifact || !Array.isArray(list.data?.artifacts)) return []
    const candidates = htmlOnly ? list.data.artifacts.filter(item => isHtmlPath(item.name)) : list.data.artifacts
    const group = groupArtifacts(candidates).find(item =>
      item.versions.some(version => version.id === artifact.id),
    )
    return group?.versions ?? []
  }, [artifact, htmlOnly, list.data])
}

/** Accessible version switcher and one-click Latest jump for a multi-version artifact.
 *  Renders nothing for single-version artifacts so the bar keeps its existing layout. */
export function ArtifactVersionControls({
  versions,
  currentId,
  onSelect,
}: {
  versions: readonly PublishedArtifact[]
  currentId: string
  onSelect: (id: string) => void
}) {
  if (versions.length <= 1) return null
  const currentIndex = versions.findIndex(version => version.id === currentId)
  if (currentIndex < 0) return null
  const latest = versions[versions.length - 1]!
  const isLatest = latest.id === currentId
  const newestFirst = versions.map((version, index) => ({ version, number: index + 1 })).reverse()

  return (
    <div data-slot="artifact-version-controls" className="flex shrink-0 items-center gap-1">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="outline"
            data-slot="artifact-version-switcher"
            aria-label={`Artifact version v${currentIndex + 1} of ${versions.length}`}
            className="gap-1 px-2.5 text-xs tabular-nums"
          >
            <span>v{currentIndex + 1} of {versions.length}</span>
            <ChevronDownIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-52">
          {newestFirst.map(({ version, number }) => {
            const active = version.id === currentId
            const newest = version.id === latest.id
            return (
              <DropdownMenuItem
                key={version.id}
                data-slot="artifact-version-option"
                data-version-id={version.id}
                aria-current={active ? 'true' : undefined}
                className="flex min-h-tap items-center justify-between gap-3 text-xs"
                onSelect={() => { if (!active) onSelect(version.id) }}
              >
                <span className="flex items-center gap-1.5 font-medium text-foreground tabular-nums">
                  <CheckIcon aria-hidden="true" className={`size-3.5 ${active ? 'opacity-100' : 'opacity-0'}`} />
                  <span>v{number}{newest ? ' (Latest)' : ''}</span>
                </span>
                <span className="text-muted-foreground tabular-nums">
                  <RelativeTime iso={version.createdAt} /> · {formatFileSize(version.size)}
                </span>
              </DropdownMenuItem>
            )
          })}
        </DropdownMenuContent>
      </DropdownMenu>
      {!isLatest ? (
        <Button
          type="button"
          variant="ghost"
          data-slot="artifact-version-latest"
          className="px-2.5 text-xs text-accent-text"
          onClick={() => onSelect(latest.id)}
        >
          Latest
        </Button>
      ) : null}
    </div>
  )
}
