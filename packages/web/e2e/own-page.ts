export type CdpRequest = (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<any>
export type CdpSubscribe = (listener: (event: { method: string; params: any; sessionId?: string }) => void) => () => void
export type OwnPageWork<T> = (page: { targetId: string; sessionId: string }, request: CdpRequest, subscribe: CdpSubscribe) => Promise<T>

/** One flattened CDP session on the agent-browser tab at `url`, run inside `AgentBrowser.withCdp`.
 *  Chrome starts with a second page target (`chrome://newtab/`), so "the first page target" can be
 *  that tab. Fronting or navigating it hides the agent-browser tab: the next frame wait never
 *  returns, and every later agent-browser command queues behind it (hearsay-tools/squawk#5379).
 *
 *  `work` may turn on browser-wide `Target.setAutoAttach` with `waitForDebuggerOnStart`. On exit
 *  this turns it off and releases every worker still paused on this connection, then fails when
 *  the tab is no longer visible. */
export async function onOwnPage<T>(url: string, request: CdpRequest, subscribe: CdpSubscribe, work: OwnPageWork<T>): Promise<T> {
  const { targetInfos } = await request('Target.getTargets')
  const matches = targetInfos.filter((entry: { type: string; url: string }) => entry.type === 'page' && entry.url === url)
  if (matches.length !== 1) throw new Error(`Expected one agent-browser page at ${url}, found ${matches.length}`)
  const target = matches[0]
  const { sessionId } = await request('Target.attachToTarget', { targetId: target.targetId, flatten: true })
  const paused = new Set<string>()
  const off = subscribe((event) => {
    if (event.method === 'Target.attachedToTarget' && event.params.waitingForDebugger) paused.add(event.params.sessionId)
    if (event.method === 'Target.detachedFromTarget') paused.delete(event.params.sessionId)
  })
  let result: T
  try {
    result = await work({ targetId: target.targetId, sessionId }, request, subscribe)
  } finally {
    off()
    await request('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false }).catch(() => undefined)
    for (const worker of paused) await request('Runtime.runIfWaitingForDebugger', {}, worker).catch(() => undefined)
  }
  const state = (await request('Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true }, sessionId)).result.value
  if (state !== 'visible') throw new Error(`The agent-browser tab at ${url} is ${state} after a CDP step: another tab was brought to the front`)
  await request('Target.detachFromTarget', { sessionId })
  return result
}
