// @vitest-environment node
import { expect, it } from 'vitest'

import { STATION_IDS } from '@/lib/station-model'
import { escapeTarget } from '@/lib/use-ground-escape'

const LOCAL = STATION_IDS.filter((id) => id !== 'github')

it.each([
  { page: 'a page of the same project', last: { scope: 'a', id: 'github' }, scope: 'a', stations: STATION_IDS, to: '/p/a/github' },
  { page: 'a page of another project, which has the station', last: { scope: 'a', id: 'github' }, scope: 'b', stations: STATION_IDS, to: '/p/b/github' },
  { page: 'a page of another project without that station', last: { scope: 'a', id: 'github' }, scope: 'b', stations: LOCAL, to: '/p/b/needs-you' },
  { page: 'a page of All projects', last: { scope: 'a', id: 'github' }, scope: null, stations: LOCAL, to: '/p/a/github' },
  { page: 'a project page opened from All projects', last: { scope: null, id: 'working' }, scope: 'a', stations: LOCAL, to: '/p/a/working' },
  { page: 'a direct link to a project page', last: null, scope: 'a/b', stations: LOCAL, to: '/p/a%2Fb/needs-you' },
  { page: 'a direct link to a page of All projects', last: null, scope: null, stations: LOCAL, to: '/needs-you' },
] as const)('goes from $page to $to', ({ last, scope, stations, to }) => {
  expect(escapeTarget(last, scope, stations)).toBe(to)
})
