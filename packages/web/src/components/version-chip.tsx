import { isNewerVersion } from '@open-mercato/cezar-api-client/contract/version'
import { StatusDot } from '@/components/status-dot'

/**
 * The `v{version}` chip. A higher-precedence Stable release gets a quiet pending dot.
 *
 * The chip yields to the fixed 44px action when a nightly version is long. The full string
 * remains in the DOM for assistive tech and in `title` for pointer readers when it truncates.
 */
export function VersionChip({ version, latestVersion }: { version: string; latestVersion: string | null }) {
  const updateAvailable = Boolean(latestVersion && isNewerVersion(latestVersion, version))
  return (
    <span
      data-slot="version-chip"
      data-update-available={updateAvailable ? 'true' : undefined}
      title={updateAvailable ? `v${version} — update available: v${latestVersion}` : `v${version}`}
      className="flex min-w-0 items-center gap-1 font-mono text-xs text-soft-foreground"
    >
      {updateAvailable ? <StatusDot tone="pending" className="size-[5px] shrink-0" /> : null}
      <span className="truncate">v{version}</span>
    </span>
  )
}
