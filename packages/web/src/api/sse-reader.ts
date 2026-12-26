import { LIVE_BYTE_LIMIT } from '@open-mercato/cezar-api-client/contract/live-limits'

/** Fetch-based SSE, usable in SharedWorker and with POST subscription bodies. */
export interface SseFrame { event: string; data: string; id: string }
export async function readSse(response: Response, frame: (frame: SseFrame) => void, signal: AbortSignal): Promise<void> {
  if (!response.ok || !response.body) throw new Error(`live stream HTTP ${response.status}`)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let heldCR = ''
  let pending = '', data: string[] = [], event = '', id = '', size = 0
  const abort = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', abort, { once: true })
  const count = (part: string, terminatorBytes: number, reserved = 0) => {
    // Streaming decode emits whole code points. Count each fragment after BOM removal and UTF-8 replacement.
    size += (part ? encoder.encode(part).length : 0) + terminatorBytes
    if (size + reserved > LIVE_BYTE_LIMIT) throw new Error('SSE frame exceeds limit')
  }
  const line = (value: string) => {
    if (value === '') {
      if (data.length) frame({ event: event || 'message', data: data.join('\n'), id })
      data = []; event = ''; size = 0
      return
    }
    if (value.startsWith(':')) return
    const colon = value.indexOf(':')
    const field = colon < 0 ? value : value.slice(0, colon)
    const body = colon < 0 ? '' : value.slice(colon + 1).replace(/^ /, '')
    if (field === 'data') data.push(body)
    else if (field === 'event') event = body
    else if (field === 'id' && !body.includes('\0')) id = body
  }
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      const chunk = heldCR + decoder.decode(value, { stream: true })
      let start = 0
      for (const match of chunk.matchAll(/\r\n|[\r\n]/g)) {
        if (match[0] === '\r' && match.index === chunk.length - 1) break
        const part = chunk.slice(start, match.index)
        count(part, match[0].length)
        line(pending + part)
        pending = ''
        start = match.index + match[0].length
      }
      // A final CR may start CRLF. Check its byte now but charge it with the next terminator.
      heldCR = chunk.endsWith('\r') ? '\r' : ''
      if (start < chunk.length) {
        const tail = chunk.slice(start, chunk.length - heldCR.length)
        count(tail, 0, heldCR.length)
        pending += tail
      }
    }
    signal.throwIfAborted()
  } finally {
    signal.removeEventListener('abort', abort)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
