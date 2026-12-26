// @vitest-environment node
import { expect, it } from 'vitest'

import { STATION_IDS } from '@/lib/station-model'
import { escapeTarget } from '@/lib/use-ground-escape'

const LOCAL = STATION_IDS.filter((id) => id !== 'github')

// The cases of a real page are in `components/desktop-shell.test.tsx`.
it.each([
  { page: 'a page of another project without that station', last: { scope: 'a', id: 'github' }, scope: 'b', stations: LOCAL, to: '/p/b/needs-you' },
  { page: 'a project page opened from All projects', last: { scope: null, id: 'working' }, scope: 'a', stations: LOCAL, to: '/p/a/working' },
  { page: 'a project page whose id needs encoding', last: null, scope: 'a/b', stations: LOCAL, to: '/p/a%2Fb/needs-you' },
] as const)('goes from $page to $to', ({ last, scope, stations, to }) => {
  expect(escapeTarget(last, scope, stations)).toBe(to)
})
