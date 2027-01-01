// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { setApiTransport } from './transport'
import { requestUpdateGuidance } from './update-guidance'

afterEach(() => {
  setApiScope(null)
  resetHostContextForTests()
})

it('posts directly to main even on a connected project deep link and validates the reply', async ({ onTestFinished }) => {
  initHostContext({ pathname: '/h/remote/p/demo/git', mainApiBase: '/base' })
  setApiScope('demo')
  const result = { state: 'inspected', dev: false, remainingMs: 2000, id: crypto.randomUUID() }
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(result)).mockResolvedValueOnce(Response.json({ ...result, command: 'unexpected' }))
  onTestFinished(setApiTransport(fetch))
  const signal = new AbortController().signal
  expect(await requestUpdateGuidance({ action: 'inspect' }, signal)).toEqual(result)
  const [url, init] = fetch.mock.calls[0]!
  expect(url).toBe('/base/api/v1/update-guidance')
  expect(init).toMatchObject({ method: 'POST', body: '{"action":"inspect"}', cache: 'no-store', redirect: 'error' })
  expect(new Headers(init.headers).get('x-hsq-direct')).toBe('1')
  await expect(requestUpdateGuidance({ action: 'inspect' }, signal)).rejects.toThrow()
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('returns a stale review denial without retrying the one-use ID', async ({ onTestFinished }) => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ error: 'Review unavailable.' }, { status: 409 }))
  onTestFinished(setApiTransport(fetch))
  await expect(requestUpdateGuidance({ action: 'copy', id: crypto.randomUUID() }, new AbortController().signal))
    .rejects.toMatchObject({ status: 409, message: 'Review unavailable.' })
  expect(fetch).toHaveBeenCalledTimes(1)
})
