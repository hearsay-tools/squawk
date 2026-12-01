import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useMainHealth } from '@/api/hosts'
import { useHealth } from '@/api/queries'
import { Button } from '@/components/ui/button'
import { isHostPrefixed } from '@/lib/host-context'
import { alreadyReloadedFor, hasUnsentInput, observeServerVersion, reloadForVersion, trackTyping } from '@/lib/version-reload'

/** How often a waiting reload checks again whether the unsent input is gone. */
const RETRY_MS = 2000

type Phase = 'reloading' | 'waiting-for-input' | 'manual'

/**
 * Reloads the cockpit when the server version changes (rules in `lib/version-reload.ts`), and
 * says so in the banner row: "Squawk was updated" with what happens next.
 * Under `/h/<hostId>/…`, tracks the main server's version because the cockpit bundle is served by
 * the main server even if a remote host answers `409 version-mismatch`.
 */
export function VersionReloadNotice({ reload }: { reload?: () => void }) {
  const hostPrefixed = isHostPrefixed()
  const activeHealth = useHealth()
  const mainHealth = useMainHealth(hostPrefixed)
  const version = hostPrefixed ? mainHealth.data?.version : activeHealth.data?.version
  const page = useQueryClient()
  const [target, setTarget] = useState<string | null>(null)
  const [phase, setPhase] = useState<Phase>('reloading')

  // From the first render on, so a field typed into before an upgrade counts.
  useEffect(() => trackTyping(), [])

  useEffect(() => {
    const changed = observeServerVersion(page, version)
    if (changed !== null) setTarget(changed)
  }, [page, version])

  useEffect(() => {
    if (target === null) return
    if (alreadyReloadedFor(target)) {
      setPhase('manual')
      return
    }
    const attempt = (): boolean => {
      if (hasUnsentInput()) {
        setPhase('waiting-for-input')
        return false
      }
      setPhase('reloading')
      reloadForVersion(target, reload)
      return true
    }
    if (attempt()) return
    const timer = window.setInterval(() => {
      if (attempt()) window.clearInterval(timer)
    }, RETRY_MS)
    return () => window.clearInterval(timer)
  }, [target, reload])

  if (target === null) return null
  return (
    <div
      data-slot="version-reload"
      data-phase={phase}
      role="status"
      className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-muted/50 px-4 py-1 text-sm text-foreground"
    >
      <span>
        {phase === 'reloading'
          ? `Squawk was updated to ${target}. Reloading…`
          : phase === 'waiting-for-input'
            ? `Squawk was updated to ${target}. It reloads once your unsent message is sent or cleared.`
            : `Squawk was updated to ${target}. Reload to use the new version.`}
      </span>
      {phase === 'reloading' ? null : (
        <Button type="button" size="sm" variant="outline" className="ml-auto" data-action="version-reload" onClick={() => reloadForVersion(target, reload)}>
          Reload now
        </Button>
      )}
    </div>
  )
}
