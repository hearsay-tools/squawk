/** Anonymous all-30 sample. Only the group, whole seconds since output and stage index remain.
 * Stage: -1 none, then Plan through Land in contract order. */
export const flightMix = [
  ['hold', 3016, 0], ['hold', 457, -1], ['run', 2, 3], ['run', 71, 1], ['hold', 111, 1],
  ['hold', 1669, 0], ['hold', 196, 1], ['run', 2, 1], ['run', 6, 1], ['run', 9, 0],
  ['run', 6, 1], ['run', 3, 1], ['hold', 651, 1], ['hold', 2641, 1], ['hold', 16997, 0],
  ['run', 9, 2], ['run', 24, -1], ['run', 84, 1], ['hold', 45060, 0], ['hold', 202, 0],
  ['hold', 206, 1], ['run', 1, 0], ['run', 3, 1], ['hold', 282, 0], ['run', 1, 1],
  ['run', 45, 0], ['hold', 1995, -1], ['hold', 51, 1], ['hold', 31, 2], ['hold', 16795, -1],
] as const

/** At 45 degrees the transparent corners of the rotating sweep reach farthest. */
export const freezeSweepAt45 = `(() => {
  const sweep = document.querySelector('.flight-sweep').getAnimations()[0];
  sweep.pause();
  sweep.currentTime = sweep.effect.getComputedTiming().duration / 8;
})()`

/** Render the whole board, including its detail reader, with stages the dry-run store cannot produce. */
export const flightBoard = `
  import React from 'react'
  import { createRoot } from 'react-dom/client'
  import { MemoryRouter } from 'react-router'
  import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
  import { setApiTransport } from '../../src/api/transport'
  import { StationPageContext } from '../../src/components/shell-contexts'
  import { FlightPage } from '../../src/routes/working/flight-page'
  import { TaskControlStrip } from '../../src/routes/task-list-parts'
  import { RUNNERS_RESPONSE } from '../../src/test/runners.testkit'
  import '../../src/routes/task-thread/session-layout.css'
  import '../../src/styles/index.css'

  const now = Date.now()
  const ago = seconds => new Date(now - seconds * 1000).toISOString()
  const titles = ['Check the release bundle', 'Rebuild the search index', 'Add a parcel timeline',
    'Review the delivery form', 'Validate warehouse manifests', 'Schedule the next import',
    'Confirm the tracking format', 'Check address labels', 'Prepare the weekly report']
  const flights = ${JSON.stringify(flightMix)}.map(([state, age, step], i) => {
    const status = state === 'run' ? 'running' : 'waiting'
    const projectId = i % 2 ? 'parcel' : 'warehouse'
    const title = titles[i] ?? 'Batch ' + i + ': validate warehouse manifests and shipment tracking numbers'
    const run = { id: String(i), squawkCode: String(1000 + i * 37), projectId, title, titleSummary: title, task: title, archived: false,
      status, createdAt: ago(50000 - i), startedAt: ago(50000 - i), waitingOn: state === 'run' ? undefined : { kind: 'workers', count: 2 } }
    return { key: projectId + '/' + i, projectId, run, global: { run, projectName: i % 2 ? 'Parcel' : 'An exceptionally long name for a project' },
      live: { runId: run.id, status, lastOutputAt: ago(age), stage: ['plan', 'build', 'verify', 'deliver'][step], workers: [],
        outputs: [state === 'run' ? 'Checking the latest delivery records' : 'Sent the list for verification'] } }
  })
  const uuid = i => '10000000-0000-4000-8000-' + String(i).padStart(12, '0')
  let family = []
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false, queryFn: async () => null } } })
  client.setQueryData(['workspace', 'runners'], RUNNERS_RESPONSE)
  setApiTransport(async url => {
    const run = flights.find(item => url.endsWith('/runs/' + item.run.id))?.run
    if (run) return Response.json({ ...run, runner: 'claude', workflow: 'quick-task', tokensUsed: 0, steps: [], delegation: { role: 'root', permissions: [], receipts: [] } })
    if (url.endsWith('/relationships')) return Response.json({ workers: family.map(({ runId, status }) => ({ workerId: runId, parentRunId: uuid(99), status, settled: status === 'done',
      workspace: { ownerRunId: runId, resourceId: runId, kind: 'owned-isolated', path: '/work/' + runId, branch: runId, baselineSha: 'a'.repeat(40) } })),
      titles: family.map(({ runId, title }) => ({ id: runId, title })) })
    if (url.endsWith('/history')) return Response.json({ events: [], itemCount: 0, liveCursor: 'cursor', asOfSeq: 0, hasOlder: false })
    if (url.endsWith('/history-context')) return Response.json({ contextEvents: [], asOfSeq: 0 })
    return Response.json([])
  })
  const root = createRoot(document.getElementById('root'))
  const noop = () => {}
  const data = { dial: true, availability: 'available', activity: { dataUpdatedAt: now }, snapshot: { generatedAt: ago(0), projects: [] } }
  window.draw = count => {
    const rows = flights.slice(0, count).map(row => ({ ...row, live: { ...row.live } }))
    if (count === 3) {
      const live = rows.find(row => row.run.status === 'running').live
      live.outputs = titles.slice(0, 3).map(title => (title + ' for the next delivery. ').repeat(3))
      live.workers = titles.slice(3).map((title, i) => ({ runId: uuid(i), title, status: i < 2 ? 'running' : 'done', rung: i < 2 ? 'running' : 'done' }))
      family = live.workers
    }
    const source = { data: { counts: { inMotion: count }, decisions: [] }, unread: false, incomplete: false, otherHosts: null }
    root.render(<MemoryRouter><QueryClientProvider client={client}><StationPageContext.Provider value={source}>
      <FlightPage group={{ members: new Set(), show: noop }} projectId={null} name="All projects" data={data} newTaskProject="parcel"
        all={rows} visible={rows} needsYou={[]} unread={[]} pending={false} failed={false} retry={noop} clear={noop} filtered={false}>
        <TaskControlStrip query="" onQueryChange={noop} searchPlaceholder="Search working tasks across projects…"
          searchLabel="Search working tasks across projects" origin="all" originCounts={{}} taskFilters={[]} onOriginChange={noop} />
      </FlightPage>
    </StationPageContext.Provider></QueryClientProvider></MemoryRouter>)
  }
  window.draw(30)`
