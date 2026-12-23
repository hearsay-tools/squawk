import { useCallback, useEffect, useRef, useState } from 'react'
import { onLiveReconcile, onWorkspaceEvent, pluginApiRequest, useInvalidateCockpitQueries } from '@hearsay-tools/squawk/cockpit-kit'
import { TASK_STATES } from '@hearsay-tools/squawk/plugin/contract/attention-constants'
import type { CreateWebhookInput, TestWebhookResponse, UpdateWebhookInput, Webhook } from '../contract.ts'

const path = (project: string) => `/projects/${encodeURIComponent(project)}/webhooks`

function checkWebhook(hook: Webhook) {
  if (!hook || typeof hook.id !== 'string' || !hook.id || hook.id === '.' || hook.id === '..' ||
    typeof hook.name !== 'string' || typeof hook.url !== 'string' || typeof hook.tokenSet !== 'boolean' ||
    typeof hook.agent !== 'boolean' || typeof hook.tasks !== 'boolean' || 'token' in hook ||
    (hook.description !== undefined && typeof hook.description !== 'string')) throw new Error('Invalid webhook response.')
  if (hook.triggers !== undefined && (!Array.isArray(hook.triggers) || hook.triggers.some(t => !TASK_STATES.includes(t)))) {
    throw new Error('Invalid webhook triggers.')
  }
  return hook
}

/** No id means an uncertain write: read back without assuming success. */
export type Changed = (id?: string, value?: Webhook) => void

/** Keep one request generation per mounted project. A late read cannot undo a write. */
export function useWebhooks(projectId: string) {
  const [webhooks, setWebhooks] = useState<Webhook[]>()
  const [error, setError] = useState('')
  const invalidate = useInvalidateCockpitQueries()
  const pending = useRef<AbortController | null>(null)
  const refresh = useCallback(async () => {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    const { signal } = controller
    try {
      const response = await pluginApiRequest<{ webhooks: Webhook[] }>(path(projectId), { scope: 'workspace', signal })
      if (signal.aborted) return
      const next = response.webhooks.map(checkWebhook)
      if (new Set(next.map(hook => hook.id)).size !== next.length) throw new Error('Duplicate webhook IDs.')
      setWebhooks(next)
      setError('')
    } catch (cause) {
      if (!signal.aborted) setError(`Could not load Webhooks: ${String(cause)}`)
    }
  }, [projectId])
  useEffect(() => {
    void refresh()
    window.addEventListener('focus', refresh)
    const reconcile = onLiveReconcile(refresh)
    const unsubscribe = onWorkspaceEvent(name => { if (name === 'project-updated') void refresh() })
    return () => {
      pending.current?.abort()
      window.removeEventListener('focus', refresh)
      reconcile()
      unsubscribe()
    }
  }, [refresh])
  const changed: Changed = (id, value) => {
    void invalidate('projects')
    if (pending.current?.signal.aborted) return
    if (id !== undefined) setWebhooks(current => {
      if (!current) return current
      if (!value) return current.filter(hook => hook.id !== id)
      if (!current.some(hook => hook.id === id)) return [...current, value]
      return current.map(hook => hook.id === id ? value : hook)
    })
    void refresh()
  }
  return { webhooks, error, refresh, changed }
}

export function useWebhookAction(projectId: string, changed: Changed, id = '') {
  const [busy, setBusy] = useState(false)
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const base = path(projectId)
  const item = `${base}/${encodeURIComponent(id)}`
  async function run<T>(send: () => Promise<T>, mutation = true) {
    if (!mounted.current) throw new Error('The webhook editor has closed.')
    setBusy(true)
    try {
      return await send()
    } catch (error) {
      // The server may have committed even if the response never reached us.
      if (mutation) changed()
      throw error
    } finally { setBusy(false) }
  }
  async function write(method: 'POST' | 'PATCH', body: CreateWebhookInput | UpdateWebhookInput) {
    const answer = await pluginApiRequest<{ webhook: Webhook }>(method === 'POST' ? base : item, { scope: 'workspace', method, body })
    const webhook = checkWebhook(answer.webhook)
    changed(webhook.id, webhook)
    return webhook
  }
  return {
    busy,
    create: (body: CreateWebhookInput) => run(() => write('POST', body)),
    update: (body: UpdateWebhookInput) => run(() => write('PATCH', body)),
    remove: () => run(async () => {
      await pluginApiRequest(item, { scope: 'workspace', method: 'DELETE' })
      changed(id)
    }),
    test: () => run(() => pluginApiRequest<TestWebhookResponse>(`${item}/test`, { scope: 'workspace', method: 'POST' }), false),
  }
}
