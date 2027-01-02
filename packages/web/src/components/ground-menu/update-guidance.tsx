import { useEffect, useEffectEvent, useRef, useState } from 'react'
import type { UpdateChannel, UpdateGuidance, UpdateGuidanceRequest } from '@open-mercato/cezar-api-client/contract/update-guidance'
import { ApiError } from '@/api/client-core'
import { onLiveReconcile } from '@/api/live-coordinator'
import { requestUpdateGuidance } from '@/api/update-guidance'
import { CopyIcon } from '@/components/design-icons'
import { Button } from '@/components/ui/button'
import { Dialog, DialogBody, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { isHostPrefixed } from '@/lib/host-context'

const labels = { stable: 'Stable', nightly: 'Nightly', dev: 'Dev' }
const expired = 'This review is no longer current.'
const failure = 'Could not verify this update. Check your connection and administrator access.'
type Review = Extract<UpdateGuidance, { channel: UpdateChannel }>
type Action = Exclude<UpdateGuidanceRequest, { action: 'inspect' }> | { action: 'inspect'; channel?: UpdateChannel }
type State =
  | { kind: 'busy'; message: string }
  | { kind: 'error'; message: string }
  | { kind: 'review'; result: Review }
  | { kind: 'unavailable'; message: string; dev: boolean }
  | { kind: 'done'; message: string; command?: string }

function grantHelp(error: unknown) {
  if (!(error instanceof ApiError) || error.status !== 409) return null
  const port = /^Ask the host operator to run hsq remote-settings enable --port ([1-9]\d{0,4})\.$/.exec(error.message)?.[1]
  return port && Number(port) <= 65535 ? error.message : null
}

function errorText(error: unknown) {
  return grantHelp(error) ?? (error instanceof ApiError && error.status === 409 ? expired : failure)
}

async function copy(command: string, instructions: string, deadline: number): Promise<State> {
  if (performance.now() >= deadline) return { kind: 'error', message: expired }
  try {
    await navigator.clipboard.writeText(command)
    return { kind: 'done', message: 'Command copied.' }
  } catch {
    return { kind: 'done', message: `${instructions}\n\nClipboard unavailable. Select the command and copy it manually.`, command }
  }
}

/** After an unavailable tag there is no continuation. Start a fresh inspection
 * for the next explicit choice and check the new launcher's allowed channels. */
async function prepare(body: Action, signal: AbortSignal, prior?: Review) {
  if (body.action !== 'inspect') {
    if (!prior || body.id !== prior.id) throw new Error()
    return { request: body, session: prior }
  }
  const session = await requestUpdateGuidance({ action: 'inspect' }, signal)
  signal.throwIfAborted()
  if (session.state !== 'inspected') throw new Error()
  return { request: { action: 'review' as const, id: session.id, channel: body.channel }, session }
}

async function step(body: Action, signal: AbortSignal, deadline: number, prior?: Review): Promise<State> {
  const { request, session } = await prepare(body, signal, prior)
  signal.throwIfAborted()
  const channel = request.action === 'review' ? request.channel : prior?.channel
  if (channel === 'dev' && !session.dev) throw new Error()
  const result = await requestUpdateGuidance(request, signal)
  signal.throwIfAborted()
  if (result.state === 'unavailable') return { kind: 'unavailable', message: result.message, dev: session.dev }
  if (request.action === 'copy') {
    if (prior?.state !== 'ready' || result.state !== 'copied' || result.command !== prior.command) throw new Error()
    return copy(result.command, prior.message, deadline)
  }
  if (!('channel' in result) || result.channel !== (channel ?? 'stable') || result.dev !== session.dev || result.id === session.id) throw new Error()
  if (result.state === 'lower' && (!channel || request.action !== 'review')) throw new Error()
  return { kind: 'review', result }
}

function useDisconnect(onDisconnect: () => void) {
  const disconnect = useEffectEvent(onDisconnect)
  useEffect(() => {
    const invalidate = () => disconnect()
    const unsubscribe = onLiveReconcile((_, periodic) => { if (!periodic && !isHostPrefixed()) invalidate() })
    window.addEventListener('offline', invalidate)
    window.addEventListener('online', invalidate)
    return () => {
      unsubscribe()
      window.removeEventListener('offline', invalidate)
      window.removeEventListener('online', invalidate)
    }
  }, [])
}

function useReview() {
  const [state, set] = useState<State>({ kind: 'busy', message: 'Checking Stable…' })
  const active = useRef<AbortController | null>(null)
  const deadline = useRef(Infinity)
  const expires = useRef<number | undefined>(undefined)
  function clear() {
    active.current?.abort()
    window.clearTimeout(expires.current)
  }
  function invalidate() {
    clear()
    set({ kind: 'error', message: expired })
  }
  async function send(body: Action, prior?: Review) {
    // A continuation consumes its ID, not its deadline. Keep expiry active
    // during the fetch and the clipboard prompt, including manual fallback.
    active.current?.abort()
    if (body.action === 'inspect') {
      window.clearTimeout(expires.current)
      deadline.current = Infinity
    }
    if (performance.now() >= deadline.current) return invalidate()
    const controller = new AbortController()
    active.current = controller
    const started = performance.now()
    const timeout = window.setTimeout(invalidate, 18_000)
    controller.signal.addEventListener('abort', () => window.clearTimeout(timeout), { once: true })
    const signal = controller.signal
    set({ kind: 'busy', message: body.action === 'inspect' && !body.channel ? 'Checking Stable…' : 'Checking the exact build…' })
    try {
      const next = await step(body, signal, deadline.current, prior)
      signal.throwIfAborted()
      if (next.kind === 'review') {
        deadline.current = Math.min(deadline.current, started + next.result.remainingMs)
        window.clearTimeout(expires.current)
        const left = deadline.current - performance.now()
        if (left <= 0) return invalidate()
        expires.current = window.setTimeout(invalidate, left)
      }
      if (performance.now() >= deadline.current) return invalidate()
      set(next)
    } catch (error) {
      if (!controller.signal.aborted) set({ kind: 'error', message: errorText(error) })
    } finally {
      window.clearTimeout(timeout)
    }
  }
  useEffect(() => {
    void send({ action: 'inspect' })
    return clear
  }, [])
  useDisconnect(invalidate)
  return { state, send }
}

function ReviewBody() {
  const { state, send } = useReview()
  const result = state.kind === 'review' ? state.result : null
  const command = result?.state === 'ready' ? result.command : state.kind === 'done' ? state.command : undefined
  const unavailable = state.kind === 'unavailable'
  const dev = unavailable ? state.dev : result?.dev
  const channels: UpdateChannel[] = dev ? ['stable', 'nightly', 'dev'] : ['stable', 'nightly']
  return (
    <>
      <DialogBody className="flex flex-col gap-4 text-sm">
        {(result || unavailable) && (
          <div role="group" aria-label="Review channel" className="flex flex-wrap gap-2">
            {channels.map(channel => (
              <Button key={channel} data-channel={channel} variant={result?.channel === channel ? 'contrast' : 'outline'} aria-pressed={result?.channel === channel}
                onClick={() => void (result ? send({ action: 'review', id: result.id, channel }, result) : send({ action: 'inspect', channel }))}>{labels[channel]}</Button>
            ))}
          </div>
        )}
        <p role="status" className="whitespace-pre-wrap wrap-anywhere">{state.kind === 'review' ? state.result.message : state.message}</p>
        {command && <code className="rounded-md border bg-muted p-3 font-mono text-[13px] leading-relaxed whitespace-pre-wrap wrap-anywhere select-all">{command}</code>}
      </DialogBody>
      <DialogFooter>
        <DialogClose asChild><Button variant="outline">Close</Button></DialogClose>
        {result?.state === 'lower' && <Button data-action="confirm-downgrade" onClick={() => void send({ action: 'confirm', id: result.id }, result)}>Confirm downgrade</Button>}
        {result?.state === 'ready' && <Button data-action="copy-command" onClick={() => void send({ action: 'copy', id: result.id }, result)}><CopyIcon aria-hidden="true" />Copy command</Button>}
        {(state.kind === 'error' || state.kind === 'done') && <Button onClick={() => void send({ action: 'inspect' })}>Review again</Button>}
      </DialogFooter>
    </>
  )
}

export type UpdateAccess = 'pending' | 'unavailable' | 'reader' | 'admin'
type DialogProps = { access: UpdateAccess; onClose: () => void }

function AccessNotice({ access, onClose }: DialogProps) {
  const [help, setHelp] = useState<string | null>(null)
  useDisconnect(onClose)
  useEffect(() => {
    if (access !== 'reader') return
    const controller = new AbortController()
    const { signal } = controller
    // Only the server knows whether a grant applies and on which port. Never
    // follow a successful inspection here, even if health was out of date.
    // Let cleanup cancel the first mount during a Strict Mode replay.
    queueMicrotask(() => {
      if (signal.aborted) return
      void requestUpdateGuidance({ action: 'inspect' }, signal).catch(error => {
        if (!signal.aborted) setHelp(grantHelp(error))
      })
    })
    const timeout = window.setTimeout(() => controller.abort(), 18_000)
    return () => { controller.abort(); window.clearTimeout(timeout) }
  }, [access])
  const message = access === 'pending' ? 'Checking access to the main cockpit…' : failure
  return (
    <>
      <p role="status" className="text-sm wrap-anywhere">{access === 'reader' ? help ?? 'Ask an administrator of the main cockpit to review updates.' : message}</p>
      <DialogFooter showCloseButton />
    </>
  )
}

export function UpdateGuidanceDialog({ access, onClose }: DialogProps) {
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent data-slot="update-guidance" showCloseButton={false} className="flex flex-col" onCloseAutoFocus={event => {
        event.preventDefault()
        document.querySelector<HTMLElement>('[data-slot="ground-button"], [data-tab="ground"]')?.focus()
      }}>
        <DialogHeader className="text-start">
          <DialogTitle>Review updates</DialogTitle>
          <DialogDescription>For the main cockpit server only. Nothing installs or restarts here.</DialogDescription>
        </DialogHeader>
        {access === 'admin' ? <ReviewBody /> : <AccessNotice access={access} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  )
}
