import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef } from 'react'
import type { ProviderId, ProviderStatusResponse } from '@open-mercato/cezar-api-client/contract/workspace'
import type { RunnerEntry } from '@open-mercato/cezar-api-client/contract/runners'
import { setProviderEnabled } from '@/api/client'
import { useProviderStatus, workspaceQueryKeys } from '@/api/queries'
import { Switch } from '@/components/ui/switch'
import { toast } from '@/components/ui/toaster'
import { providerStatusFor } from '@/lib/provider-status'
import { SavedCue, useSavedCue } from './save-cue'

function withProviderEnabled(
  response: ProviderStatusResponse,
  provider: ProviderId,
  enabled: boolean,
): ProviderStatusResponse {
  return {
    providers: response.providers.map((row) =>
      row.provider === provider ? { ...row, enabled } : row,
    ),
  }
}

export function useProviderEnablement() {
  const status = useProviderStatus()
  const queryClient = useQueryClient()
  const writeChain = useRef<Promise<unknown>>(Promise.resolve())
  const latestWrites = useRef<Record<string, number>>({})
  const pendingWrites = useRef<Record<string, number>>({})
  const lastConfirmed = useRef<ProviderStatusResponse | undefined>(status.data)

  useEffect(() => {
    if (!status.data) return
    if (Object.values(pendingWrites.current).every((count) => count === 0) || !lastConfirmed.current) {
      lastConfirmed.current = status.data
      return
    }
    // Status updates may arrive while a preference write is optimistic. Keep their current
    // discovery/runtime fields, but retain each pending provider's server-confirmed enablement
    // baseline so a later rollback only reverses that provider's local intent.
    lastConfirmed.current = {
      providers: status.data.providers.map((row) => ({
        ...row,
        enabled: (pendingWrites.current[row.provider] ?? 0) > 0
          ? providerStatusFor(lastConfirmed.current, row.provider)?.enabled ?? row.enabled
          : row.enabled,
      })),
    }
  }, [status.data])

  const queueToggle = useCallback(
    (provider: ProviderId, enabled: boolean, onSaved?: () => void) => {
      const key = workspaceQueryKeys.providerStatus
      const previous = queryClient.getQueryData<ProviderStatusResponse>(key)
      if (!previous) return
      if (!lastConfirmed.current) lastConfirmed.current = previous
      const optimistic = withProviderEnabled(previous, provider, enabled)
      pendingWrites.current[provider] = (pendingWrites.current[provider] ?? 0) + 1
      queryClient.setQueryData(key, optimistic)
      const seq = (latestWrites.current[provider] ?? 0) + 1
      latestWrites.current[provider] = seq
      writeChain.current = writeChain.current.then(async () => {
        try {
          const confirmed = await setProviderEnabled(provider, enabled)
          const confirmedEnabled = providerStatusFor(confirmed, provider)?.enabled
          if (confirmedEnabled === undefined) throw new Error('Provider preference was not confirmed.')
          lastConfirmed.current = withProviderEnabled(
            lastConfirmed.current ?? confirmed,
            provider,
            confirmedEnabled,
          )
          if (seq === latestWrites.current[provider]) {
            const current = queryClient.getQueryData<ProviderStatusResponse>(key)
            queryClient.setQueryData(
              key,
              current ? withProviderEnabled(current, provider, confirmedEnabled) : confirmed,
            )
            onSaved?.()
          }
        } catch (error: unknown) {
          if (seq === latestWrites.current[provider]) {
            const confirmedEnabled = providerStatusFor(lastConfirmed.current, provider)?.enabled
            const current = queryClient.getQueryData<ProviderStatusResponse>(key)
            if (current && confirmedEnabled !== undefined) {
              queryClient.setQueryData(key, withProviderEnabled(current, provider, confirmedEnabled))
            } else if (lastConfirmed.current) {
              queryClient.setQueryData(key, lastConfirmed.current)
            } else {
              queryClient.removeQueries({ queryKey: key, exact: true })
            }
            toast(error instanceof Error ? error.message : String(error), { tone: 'danger' })
          }
        } finally {
          pendingWrites.current[provider] = (pendingWrites.current[provider] ?? 0) - 1
        }
      })
    },
    [queryClient],
  )

  const enabled = status.data?.providers.filter(row => row.enabled) ?? []
  function disableAll() {
    for (const row of enabled) queueToggle(row.provider, false)
  }
  return { status, queueToggle, disableAll, canDisable: enabled.length > 0 }
}

export function ProviderSwitch({ entry, controls }: {
  entry: RunnerEntry
  controls: ReturnType<typeof useProviderEnablement>
}) {
  const cue = useSavedCue()
  const row = providerStatusFor(controls.status.data, entry.id)
  if (row?.enabled === undefined) return null
  return (
    <label className="inline-flex min-h-tap items-center gap-2 text-[13px]">
      <SavedCue saved={cue.saved} />
      {row.enabled ? 'Enabled' : 'Disabled'}
      <Switch
        checked={row.enabled}
        aria-label={`Use ${entry.displayName}`}
        onCheckedChange={enabled => controls.queueToggle(entry.id, enabled, cue.flash)}
      />
    </label>
  )
}
