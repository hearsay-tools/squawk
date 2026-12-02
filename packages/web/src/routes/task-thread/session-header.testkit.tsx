import type { ComponentProps, ReactNode } from 'react'

import type { ApiRun } from '@open-mercato/cezar-api-client'

import { RunHeader } from './run-header'
import { SessionHeaderContext, useSessionHeaderSlots } from './session-header'

type HeaderProps = Omit<ComponentProps<typeof RunHeader>, 'run' | 'activity' | 'onMarkedUnread'>

/**
 * What the task layout does around Session (hearsay-tools/squawk#4695), for tests that render
 * Session or a stand-in without the whole layout: the run header above the children, with the
 * status slots Session portals its Activity triggers into and the "Mark unread" handler it
 * registers. Extra props go to the header.
 */
export function SessionHeaderHarness({ run, children, ...header }: HeaderProps & { run: ApiRun; children?: ReactNode }) {
  const slots = useSessionHeaderSlots()
  return (
    <SessionHeaderContext.Provider value={slots.value}>
      <RunHeader run={run} activity={slots.register} onMarkedUnread={() => slots.value.markedUnread.current?.()} {...header} />
      {children}
    </SessionHeaderContext.Provider>
  )
}
