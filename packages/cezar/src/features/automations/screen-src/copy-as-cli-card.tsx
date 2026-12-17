import {
  CheckIcon,
  CopyIcon,
  Button,
  DisclosureButton,
  isHostPrefixed,
  productCommand,
  useActiveProjectId,
} from '@hearsay-tools/squawk/cockpit-kit'
import { useEffect, useId, useMemo, useRef, useState } from 'react'

import { cliOf, shellQuote } from './automation-cli'

import { cliLines } from './cli-lines'
import type { AutomationDraft, TaskAccessDefaults, TaskAccessSelection } from './editor-draft'

/**
 * "Copy as CLI" (#774, port of upstream #985): what the form holds, as the `hsq automation` line
 * that would create it — the flag form when every key has a flag, the JSON form otherwise. Built
 * from the body Save sends (`cliOf` → `toCreateBody`), so the two cannot disagree. The box shows
 * it one flag per line with backslash continuations; Copy takes the same lines. The box starts
 * folded behind its heading: Copy works either way, and the open box wraps every token
 * inside the card instead of clipping it at the right edge. The sentence under the box names the
 * primary button by its current label (hearsay-tools/squawk#4511).
 */
export function CopyAsCliCard({ draft, saveLabel, editing, accessDefaults, accessSelection }: { draft: AutomationDraft; saveLabel: string; editing: boolean; accessDefaults?: TaskAccessDefaults; accessSelection?: TaskAccessSelection }) {
  const projectId = useActiveProjectId()
  const hostPrefixed = isHostPrefixed()
  const origin = window.location.origin
  const defaultWorkers = accessDefaults?.allowWorkers
  const defaultMessaging = accessDefaults?.allowMessaging
  const includeWorkers = accessSelection?.allowWorkers
  const includeMessaging = accessSelection?.allowMessaging
  const line = useMemo(() => {
    const defaults = defaultWorkers === undefined && defaultMessaging === undefined ? undefined : { allowWorkers: defaultWorkers, allowMessaging: defaultMessaging }
    const include = includeWorkers === undefined && includeMessaging === undefined ? undefined : { allowWorkers: includeWorkers, allowMessaging: includeMessaging }
    const command = cliOf(draft, undefined, defaults, include)
    return projectId
      ? `HSQ_COCKPIT_URL=${shellQuote(origin)} HSQ_PROJECT_ID=${shellQuote(projectId)} ${command}`
      : command
  }, [defaultMessaging, defaultWorkers, draft, includeMessaging, includeWorkers, origin, projectId])
  const shown = useMemo(() => cliLines(line), [line])
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [open, setOpen] = useState(false)
  const boxId = useId()
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  // A new line is not the one that was copied.
  useEffect(() => setState('idle'), [line])

  if (hostPrefixed) {
    return (
      <section aria-labelledby="copy-as-cli-heading" data-slot="copy-as-cli" className="min-w-0 max-w-full overflow-hidden rounded-xl border border-card-edge bg-card shadow-card px-4 py-3.5">
        <h2 id="copy-as-cli-heading" className="text-[13px] font-medium text-muted-foreground">Copy as CLI</h2>
        <p data-slot="copy-as-cli-remote-note" className="mbs-2 text-xs break-words text-muted-foreground">
          Run automation CLI commands on that machine.
        </p>
      </section>
    )
  }

  const copy = async () => {
    clearTimeout(timer.current)
    try {
      await navigator.clipboard.writeText(shown)
      setState('copied')
      timer.current = setTimeout(() => setState('idle'), 1600)
    } catch {
      setState('failed')
    }
  }

  return (
    <section aria-labelledby="copy-as-cli-heading" data-slot="copy-as-cli" className="min-w-0 max-w-full overflow-hidden rounded-xl border border-card-edge bg-card shadow-card px-4 py-3.5">
      {/* One row at the 320px aside width: the heading folds the box, and Copy sits flush right
          inside the card's padding, outside the fold trigger. */}
      <div className="flex min-h-8 min-w-0 flex-nowrap items-center justify-between gap-x-2">
        <h2 id="copy-as-cli-heading" className="min-w-0 flex-1 text-[13px] font-medium text-muted-foreground">
          <DisclosureButton
            data-slot="copy-as-cli-toggle"
            open={open}
            controls={boxId}
            className="min-h-8 w-full rounded-md focus-visible:outline-2 focus-visible:outline-ring pointer-hover:text-foreground"
            onClick={() => setOpen((value) => !value)}
          >
            <span className="truncate">Copy as CLI</span>
          </DisclosureButton>
        </h2>
        <Button type="button" variant="outline" size="sm" className="ms-auto gap-1.5 px-2 text-[12px] font-medium" onClick={() => void copy()}>
          {state === 'copied' ? <CheckIcon aria-hidden="true" className="size-3.5" /> : <CopyIcon aria-hidden="true" className="size-3.5" />}
          {state === 'copied' ? 'Copied' : 'Copy'}
        </Button>
      </div>
      {/* One flag per line. A long value wraps at any character inside the box, so no token is
          ever cut off at the card's right edge. The frame carries the border and focus ring. */}
      <div
        id={boxId}
        hidden={!open}
        className="mbs-2 max-w-full rounded-lg border border-border bg-muted has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ring"
      >
        <pre data-slot="copy-as-cli-line" tabIndex={0} aria-label="Command line" className="m-0 max-w-full px-3 pt-2.5 pb-3 font-mono text-xs leading-5 break-all whitespace-pre-wrap text-muted-foreground outline-none">{shown}</pre>
      </div>
      <p role="status" className="mbs-2 text-xs break-words text-muted-foreground">
        {state === 'failed'
          ? 'Could not copy — select the line and copy it by hand.'
          : <>{`The definition ${saveLabel} would ${editing ? 'save' : 'create'}.`} <code className="rounded-sm bg-muted px-1 py-px font-mono text-xs whitespace-nowrap text-foreground [word-spacing:-0.2em]">{`${productCommand()} automation schema`}</code> prints its shape.</>}
      </p>
    </section>
  )
}
