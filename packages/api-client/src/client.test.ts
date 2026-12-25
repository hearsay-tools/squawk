// real-clock: fixed ISO timestamps exercise the wire format only.
import { Hono } from 'hono'
import type { hc } from 'hono/client'
import { createSquawkClient, type SquawkClient } from './client.ts'
import { describe, expect, expectTypeOf, it } from 'vitest'
import {
  githubChecksDataSchema,
  githubCommentCountsDataSchema,
  githubCommentsDataSchema,
  githubDataSchema,
  githubItemResponseSchema,
  githubPrChangesDataSchema,
  githubPrFactsResponseSchema,
  githubPrMergeStateResponseSchema,
  githubRefStatusDataSchema,
  githubSearchDataSchema,
} from './contract/github.ts'
import { cardThreadsResponseSchema } from './contract/review-threads.ts'
import { referenceStatusesByProjectSchema } from './contract/runs.ts'

const syncedAt = '2026-12-19T10:00:00.000Z'
const unavailable = { available: false, reason: 'offline' }

describe('SquawkClient', () => {
  const app = new Hono()
    .get('/', (c) => c.json({ root: true }))
    .get('/runs', (c) => c.json({ runs: ['a'] }))
    .post('/runs', (c) => c.json({ id: 'a' }, 201))
    .get('/runs/:id', (c) => c.json({ id: c.req.param('id') }))
    .get('/runs/:id/log', (c) => c.text('log'))
  const other = new Hono().get('/hosts', (c) => c.json({ hosts: 1 }))
  type Apps = typeof app | typeof other

  it('gives each route the type that hc gives it', () => {
    type Client = SquawkClient<Apps>
    type HonoClient = ReturnType<typeof hc<Apps>>
    expectTypeOf<keyof Client>().toEqualTypeOf<'index' | 'runs' | 'hosts'>()
    expectTypeOf<Client['index']['$get']>().toEqualTypeOf<HonoClient['index']['$get']>()
    expectTypeOf<Client['runs']['$get']>().toEqualTypeOf<HonoClient['runs']['$get']>()
    expectTypeOf<Client['runs']['$post']>().toEqualTypeOf<HonoClient['runs']['$post']>()
    expectTypeOf<Client['runs'][':id']['$get']>().toEqualTypeOf<HonoClient['runs'][':id']['$get']>()
    expectTypeOf<Client['runs'][':id']['log']['$get']>().toEqualTypeOf<HonoClient['runs'][':id']['log']['$get']>()
    expectTypeOf<Client['hosts']['$get']>().toEqualTypeOf<HonoClient['hosts']['$get']>()
    expectTypeOf<Client['runs']>().not.toHaveProperty('log')
  })

  it('reaches a route that is also the parent of another route', async () => {
    const client = createSquawkClient<typeof app>({ baseUrl: 'http://localhost', fetch: app.request.bind(app) })
    expect(await (await client.index.$get()).json()).toEqual({ root: true })
    expect(await (await client.runs.$get()).json()).toEqual({ runs: ['a'] })
    expect(await (await client.runs[':id'].$get({ param: { id: 'b' } })).json()).toEqual({ id: 'b' })
  })
})

describe('forge read contracts', () => {
  it('reads legacy and current list responses through the typed client', async () => {
    const legacy = { available: true, issues: [], prs: [] }
    let payload: unknown = legacy
    const app = new Hono().get('/github', (c) => c.json(githubDataSchema.parse(payload)))
    const client = createSquawkClient<typeof app>({ baseUrl: 'http://localhost', fetch: app.request.bind(app) })
    expect(await (await client.github.$get()).json()).toEqual(legacy)
    for (const status of ['fresh', 'refreshing', 'stale', 'rate-limited']) {
      payload = { ...legacy, sync: { status, syncedAt } }
      const data = await (await client.github.$get()).json()
      expect(data.sync).toEqual({ status, syncedAt })
    }
  })

  it.each([
    ['list', githubDataSchema, { available: true, issues: [], prs: [] }],
    ['item', githubItemResponseSchema, { available: true, item: null }],
    ['comments', githubCommentsDataSchema, { available: true, comments: [] }],
    ['checks', githubChecksDataSchema, { available: true, checks: {} }],
    ['counts', githubCommentCountsDataSchema, { available: true, counts: {} }],
    ['search', githubSearchDataSchema, { available: true, items: [] }],
    ['references', githubRefStatusDataSchema, { available: true, prs: {}, issues: {}, recheckAfterMs: null }],
    ['preview', githubPrMergeStateResponseSchema, unavailable],
    ['changes', githubPrChangesDataSchema, unavailable],
    ['facts', githubPrFactsResponseSchema, unavailable],
    ['card threads', cardThreadsResponseSchema, unavailable],
  ] as const)('%s accepts legacy payloads and keeps sync fields', (_, schema, data) => {
    expect(schema.parse(data)).toEqual(data)
    for (const sync of [
      { status: 'fresh', syncedAt },
      { status: 'refreshing', syncedAt, pollAfterMs: 1500 },
      { status: 'stale', syncedAt, error: 'offline' },
      { status: 'rate-limited', syncedAt, retryAfter: '2026-12-19T10:01:00.000Z' },
    ]) {
      expect(schema.parse({ ...data, sync })).toEqual({ ...data, sync })
    }
    expect(schema.safeParse({ ...data, sync: { status: 'refreshing', pollAfterMs: 0 } }).success).toBe(false)
  })

  it('distinguishes unknown, clear and conflicting PRs on the workspace index', () => {
    for (const fields of [{}, { conflicts: [] }, { conflicts: [42] }]) {
      const index = { local: { prs: { 42: 'ready' }, issues: {}, ...fields } }
      expect(referenceStatusesByProjectSchema.parse(index)).toStrictEqual(index)
    }
  })
})
