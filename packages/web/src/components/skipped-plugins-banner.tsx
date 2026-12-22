import { XIcon } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { Link as RouterLink, useLocation } from 'react-router'

import type { FailedPluginHealthEntry } from '@open-mercato/cezar-api-client/contract/health'
import { useHealth } from '@/api/queries'
import { StatusDot } from '@/components/status-dot'
import { isToolsPathname } from '@/lib/app-shell-route'

/** Render backticked CLI commands (such as `` `hsq plugins` ``) as inline code chips. */
export function renderPluginError(text: string): ReactNode {
  const parts = text.split(/(`[^`]+`)/g)
  if (parts.length === 1) return text
  return parts.map((part, index) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code key={index} className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
          {part.slice(1, -1)}
        </code>
      )
    }
    return part ? <span key={index}>{part}</span> : null
  })
}

export function skippedPluginKey(plugin: FailedPluginHealthEntry): string {
  return `${plugin.source}:${plugin.name}:${plugin.version ?? ''}:${plugin.error}`
}

function failureFingerprint(failed: readonly FailedPluginHealthEntry[]): string {
  return JSON.stringify(failed.map(skippedPluginKey))
}

/**
 * Shell banner showing plugins skipped at boot (`health.plugins.failed`).
 * Renders nothing when no plugin failed or when the user dismissed this exact failure list.
 * Follows the active host automatically through `useHealth()`.
 */
export function SkippedPluginsBanner() {
  const { pathname } = useLocation()
  const failed = useHealth().data?.plugins?.failed ?? []
  const [dismissed, setDismissed] = useState<string | null>(null)
  if (failed.length === 0) return null

  const fingerprint = failureFingerprint(failed)
  if (dismissed === fingerprint) return null

  const heading = failed.length === 1 ? '1 plugin skipped' : `${failed.length} plugins skipped`
  const onToolsPage = isToolsPathname(pathname)

  return (
    <div
      data-slot="skipped-plugins-banner"
      role="alert"
      className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border bg-destructive/10 px-4 py-2 text-sm text-foreground"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <StatusDot tone="danger" className="shrink-0" />
        <span className="whitespace-nowrap font-medium">{heading}</span>
      </div>
      <div className="flex shrink-0 items-center gap-3">
        {onToolsPage ? null : (
          <RouterLink
            to="/tools"
            data-slot="skipped-plugins-tools-link"
            className="font-medium underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            Tools diagnostics
          </RouterLink>
        )}
        <button
          type="button"
          aria-label="Dismiss skipped plugins alert"
          onClick={() => setDismissed(fingerprint)}
          className="relative shrink-0 rounded-sm p-1 text-muted-foreground transition-transform duration-150 ease-out active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring hover:text-foreground after:absolute after:inset-[min(0px,calc((100%-44px)/2))] after:content-['']"
        >
          <XIcon className="size-4" aria-hidden="true" />
        </button>
      </div>
      <ul className="basis-full space-y-1 ps-4 text-xs leading-relaxed text-foreground">
        {failed.map((plugin, index) => (
          <li
            key={`${skippedPluginKey(plugin)}:${index}`}
            data-slot="skipped-plugin-item"
            data-plugin={plugin.name}
            className="min-w-0 [overflow-wrap:break-word]"
          >
            <span className="font-mono font-semibold">{plugin.name}</span>
            {plugin.version ? <span className="ms-1 font-mono text-muted-foreground">v{plugin.version}</span> : null}
            <span className="ms-1.5 text-muted-foreground">({plugin.source})</span>
            <span className="mx-1.5 text-muted-foreground">—</span>
            <span>{renderPluginError(plugin.error)}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
